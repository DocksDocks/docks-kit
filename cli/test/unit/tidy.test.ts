import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runTidy } from "../../src/commands/tidy";
import { acquireKitLock, releaseKitLock } from "../../src/engine-native/kitLock";
import { kitCacheDir, tidyApplyLockPath } from "../../src/engine-native/scratch";
import {
  applyTidy,
  defaultTidyHost,
  isLocalDockerEndpoint,
  orphanParents,
  planTidy,
  resolveProcessCwds,
  tidyLogPath,
  type CwdProbe,
  type ListedProcess,
  type ProcessRow,
  type TidyAction,
  type TidyHost,
  type TidyInputs,
  type TidyPlan,
  type TidyProcess,
} from "../../src/engine-native/tidy";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { ageAdminFiles, createGitSandbox, type GitSandbox } from "../lib/gitSandbox";
import { childEnv } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const POSIX = process.platform !== "win32";
/** Mode 000 blocks `lstat` below a directory only for a POSIX user that is not root. */
const CAN_DENY = POSIX && process.getuid?.() !== 0;

let sandbox: GitSandbox;
let inputs: TidyInputs;
let rows: Array<ProcessRow>;
let busyChild: ChildProcess;
let wipOrphan: ChildProcess;
let srvOrphan: ChildProcess;
let wipOrphanExit: Promise<[number | null, NodeJS.Signals | null]>;
const children: Array<ChildProcess> = [];
const calls: Array<string> = [];
const srvApp = resolve("/srv/app");
const srvOther = resolve("/srv/other");
const LOCAL_ENDPOINT = "unix:///run/stub/docker.sock";

/** A child that only waits; tidy may signal only these PIDs. */
function spawnIdle(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  children.push(child);
  return child;
}

function ok(stdout = ""): TidyProcess {
  return { code: 0, stdout, stderr: "", missing: false };
}

interface StubOptions {
  readonly processes?: () => Promise<ReadonlyArray<ProcessRow> | undefined>;
  /** The `docker context inspect` result; a local socket by default. */
  readonly endpoint?: TidyProcess;
  /** The `docker ps` result; the four stub containers by default. */
  readonly ps?: TidyProcess;
}

function stubHost(options: StubOptions = {}): TidyHost {
  const real = defaultTidyHost();
  const containerRows = [
    ["c-merged", "running", "proj-merged", sandbox.worktrees.merged],
    ["c-wip", "running", "proj-wip", sandbox.worktrees.wip],
    ["c-gone", "exited", "proj-gone", sandbox.gone],
    ["c-other", "running", "proj-other", srvOther],
  ]
    .map((fields) => fields.join("\t"))
    .join("\n");
  return {
    git: async (args) => {
      calls.push(`git ${args.join(" ")}`);
      return real.git(args);
    },
    docker: async (args) => {
      calls.push(`docker ${args.join(" ")}`);
      return args[2] === "ps" ? (options.ps ?? ok(`${containerRows}\n`)) : ok();
    },
    dockerEndpoint: async () => options.endpoint ?? ok(`${LOCAL_ENDPOINT}\n`),
    run: async () => ({ code: null, stdout: "", stderr: "", missing: true }),
    processes: options.processes ?? (async () => rows),
    now: () => Date.now(),
  };
}

function dockerCalls(): Array<string> {
  return calls.filter((call) => call.startsWith("docker "));
}

function kinds(plan: TidyPlan, kind: TidyAction["kind"]): Array<TidyAction> {
  return plan.actions.filter((action) => action.kind === kind);
}

function keptReason(plan: TidyPlan, subject: string): string | undefined {
  return plan.kept.find((entry) => entry.subject === subject)?.reason;
}

function setAge(path: string, ageMs: number): void {
  const time = new Date(Date.now() - ageMs);
  utimesSync(path, time, time);
}

beforeAll(() => {
  sandbox = createGitSandbox();
  inputs = {
    home: sandbox.home,
    worktreeRoot: sandbox.worktreeRoot,
    scratchRoot: sandbox.scratchRoot,
  };
  const old = join(sandbox.scratchRoot, "old-ab12");
  mkdirSync(old);
  writeFileSync(join(old, "result.txt"), "x\n");
  setAge(join(old, "result.txt"), 8 * DAY_MS);
  setAge(old, 8 * DAY_MS);
  mkdirSync(join(sandbox.scratchRoot, "fresh-cd34"));

  busyChild = spawnIdle();
  wipOrphan = spawnIdle();
  srvOrphan = spawnIdle();
  wipOrphanExit = once(wipOrphan, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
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
    (pid: number): CwdProbe =>
      probes[pid] ?? { kind: "cwd", path: "/w" };

  it("drops a process that exited during the probe", () => {
    const resolved = resolveProcessCwds(
      [listed(10, "node"), listed(11, "node")],
      reader({ 11: { kind: "exited" } }),
    );

    expect(resolved?.map((row) => row.pid)).toEqual([10]);
  });

  it("keeps an unreadable systemd row without a cwd, so that its children stay orphans", () => {
    const resolved = resolveProcessCwds(
      [listed(2005, "systemd"), listed(2021, "(sd-pam)", 2005), listed(3000, "node", 2005)],
      reader({ 2005: { kind: "unreadable" }, 2021: { kind: "unreadable" } }),
    );

    expect(resolved).toBeDefined();
    expect(resolved!.find((row) => row.pid === 2005)?.cwd).toBeUndefined();
    expect(resolved!.find((row) => row.pid === 2021)?.cwd).toBeUndefined();
    expect(orphanParents(resolved!).has(2005)).toBe(true);
  });

  it.each(["ssh-agent", "gpg-agent", "/usr/bin/ssh-agent"])(
    "keeps an unreadable %s row without a cwd",
    (comm) => {
      const resolved = resolveProcessCwds(
        [listed(40, comm)],
        reader({ 40: { kind: "unreadable" } }),
      );

      expect(resolved).toEqual([{ ...listed(40, comm), cwd: undefined }]);
    },
  );

  it("returns undefined when any other live process has an unreadable cwd", () => {
    const resolved = resolveProcessCwds(
      [listed(2005, "systemd"), listed(50, "node", 2005)],
      reader({ 2005: { kind: "unreadable" }, 50: { kind: "unreadable" } }),
    );

    expect(resolved).toBeUndefined();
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
    const plan = await planTidy(inputs, stubHost());
    const { merged, wip, dirty, recent, busy } = sandbox.worktrees;

    expect(dockerCalls().length).toBeGreaterThan(0);
    for (const call of dockerCalls()) {
      expect(call.startsWith(`docker --host ${LOCAL_ENDPOINT} `)).toBe(true);
    }

    expect(kinds(plan, "remove-worktree")).toEqual([
      {
        kind: "remove-worktree",
        path: merged,
        repo: sandbox.main,
        containerIds: ["c-merged"],
        projects: ["proj-merged"],
        reason: "merged into origin/main, idle 48 h",
      },
    ]);
    expect(keptReason(plan, `worktree ${wip}`)).toBe("not merged into origin/main");
    expect(keptReason(plan, `worktree ${dirty}`)).toBe("has changes");
    expect(keptReason(plan, `worktree ${recent}`)).toBe("active 0 h ago");
    expect(keptReason(plan, `worktree ${busy}`)).toBe("in use by a running process");

    expect(kinds(plan, "stop-process")).toEqual([
      {
        kind: "stop-process",
        pid: wipOrphan.pid,
        args: "node server.js",
        cwd: wip,
        reason: "orphaned for 30 h",
      },
    ]);

    // The orphan in wip uses that worktree, so its container keeps running.
    expect(kinds(plan, "stop-containers")).toEqual([]);
    expect(keptReason(plan, `containers of proj-wip in ${wip}`)).toBe(
      "in use by a running process",
    );
    expect(kinds(plan, "remove-containers")).toEqual([
      {
        kind: "remove-containers",
        project: "proj-gone",
        workingDir: sandbox.gone,
        ids: ["c-gone"],
        reason: "directory is gone",
      },
    ]);
    expect(JSON.stringify(plan)).not.toContain("c-other");

    expect(kinds(plan, "remove-scratch")).toEqual([
      {
        kind: "remove-scratch",
        path: join(sandbox.scratchRoot, "old-ab12"),
        reason: "idle 8 d",
      },
    ]);
    expect(keptReason(plan, `scratch ${join(sandbox.scratchRoot, "fresh-cd34")}`)).toBe(
      "active 0 h ago",
    );
  });

  it("keeps every in-use-dependent candidate when the process list is unavailable", async () => {
    const plan = await planTidy(inputs, stubHost({ processes: async () => undefined }));

    expect(plan.actions.map((action) => action.kind)).toEqual(["remove-containers"]);
    expect(keptReason(plan, `worktree ${sandbox.worktrees.merged}`)).toBe(
      "process list unavailable",
    );
    expect(keptReason(plan, `scratch ${join(sandbox.scratchRoot, "old-ab12")}`)).toBe(
      "process list unavailable",
    );
    expect(plan.notes).toContain(
      "process list unavailable; kept every candidate that a running process could use",
    );
  });

  it("refuses a root that contains the home directory", async () => {
    const plan = await planTidy({ ...inputs, worktreeRoot: sandbox.base }, stubHost());

    expect(plan.notes).toContain(`refusing root ${sandbox.base}: it contains the home directory`);
    expect(kinds(plan, "remove-worktree")).toEqual([]);
  });

  it.skipIf(!CAN_DENY)("keeps the containers of a directory that it cannot check", async () => {
    const sealed = join(sandbox.worktreeRoot, "sealed");
    const workingDir = join(sealed, "app");
    mkdirSync(workingDir, { recursive: true });
    chmodSync(sealed, 0o000);
    try {
      const ps = ok(`c-sealed\texited\tproj-sealed\t${workingDir}\n`);
      const plan = await planTidy(inputs, stubHost({ ps }));

      // `existsSync` reports false for EACCES; only ENOENT or ENOTDIR means gone.
      expect(kinds(plan, "remove-containers")).toEqual([]);
      expect(plan.notes).toContain(`cannot check ${workingDir}: EACCES`);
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
      const plan = await planTidy(inputs, stubHost());

      const removed = plan.actions.some(
        (action) => action.kind === "remove-scratch" && action.path === sealed,
      );
      expect(removed).toBe(false);
      expect(keptReason(plan, `scratch ${sealed}`)).toBe(`cannot check ${sealed}: EACCES`);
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
    const plan = await planTidy(inputs, stubHost({ ps }));

    // Plain porcelain quotes the name as "caf\303\251.ts"; `-z` keeps it as is.
    expect(keptReason(plan, `worktree ${accent}`)).toBe("has changes");
    expect(kinds(plan, "stop-containers")).toEqual([]);
    expect(keptReason(plan, `containers of proj-accent in ${accent}`)).toBe("active 0 h ago");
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
    const plan = await planTidy(inputs, stubHost({ endpoint: row.endpoint }));

    // The orphan and scratch rules do not use Docker.
    expect(plan.actions.map((action) => action.kind).sort()).toEqual([
      "remove-scratch",
      "stop-process",
    ]);
    expect(keptReason(plan, `worktree ${sandbox.worktrees.merged}`)).toBe(
      "docker endpoint not local",
    );
    expect(plan.notes).toContain(
      `docker endpoint ${row.shown} is not local; skipped container rules`,
    );
    expect(dockerCalls()).toEqual([]);
  });

  it("keeps the worktree rule when docker is not installed", async () => {
    calls.length = 0;
    const missing = { code: null, stdout: "", stderr: "spawn docker ENOENT", missing: true };
    const plan = await planTidy(inputs, stubHost({ endpoint: missing }));

    expect(kinds(plan, "remove-worktree")).toEqual([
      expect.objectContaining({ path: sandbox.worktrees.merged, containerIds: [] }),
    ]);
    expect(kinds(plan, "remove-containers")).toEqual([]);
    expect(plan.notes).toContain("docker unavailable: spawn docker ENOENT");
    expect(dockerCalls()).toEqual([]);
  });

  it("keeps every removable worktree when the local daemon cannot list containers", async () => {
    const down = { code: 1, stdout: "", stderr: "Cannot connect to the daemon", missing: false };
    const plan = await planTidy(inputs, stubHost({ ps: down }));

    expect(plan.actions.map((action) => action.kind).sort()).toEqual([
      "remove-scratch",
      "stop-process",
    ]);
    expect(keptReason(plan, `worktree ${sandbox.worktrees.merged}`)).toBe(
      "container list unavailable",
    );
    expect(plan.notes).toContain("docker unavailable: Cannot connect to the daemon");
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
 *   ): Effect.Effect<void>
 *
 * `tidyCommand` resolves `--repo` into `inputs.repo` and then runs
 * `runTidy({ apply, report }, inputs, defaultTidyHost())`. With `apply`,
 * `runTidy` takes `<kitCacheDir(inputs.home)>/tidy-lock.db` through
 * `acquireKitLock(path, { waitMs: 0 })` before `planTidy`, and releases it
 * after the apply. When another holder has the lock, it prints only
 * `another docks-kit tidy run holds <path>` and leaves `process.exitCode`
 * unset. A dry run takes no lock. Each line goes out through `Console.log`.
 */
describe("runTidy", () => {
  function tidyLock(home: string): string {
    return join(kitCacheDir(home), "tidy-lock.db");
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
      await Effect.runPromise(runTidy(options, tidyInputs, host));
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
    const held = await acquireKitLock(lock, { waitMs: 0 });
    if (held.kind !== "acquired") throw new Error(`expected a free lock at ${lock}`);
    let listings = 0;
    const host = stubHost({
      processes: async () => {
        listings += 1;
        return rows;
      },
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
      releaseKitLock(held.lock);
    }
  });

  it("plans without the lock in a dry run", async () => {
    const lock = tidyLock(sandbox.home);
    const held = await acquireKitLock(lock, { waitMs: 0 });
    if (held.kind !== "acquired") throw new Error(`expected a free lock at ${lock}`);

    try {
      const result = await run({ apply: false, report: false }, inputs, stubHost());

      expect(result.lines).not.toContain(`another docks-kit tidy run holds ${lock}`);
      expect(result.lines.some((line) => line.startsWith("Dry run: "))).toBe(true);
      expect(existsSync(sandbox.worktrees.merged)).toBe(true);
    } finally {
      releaseKitLock(held.lock);
    }
  });

  it("plans only under the lock", async () => {
    // A separate home with empty roots and no containers, so the plan is empty
    // and the apply changes nothing in the shared sandbox.
    const quiet = join(sandbox.base, "quiet");
    const quietInputs: TidyInputs = {
      home: join(quiet, "home"),
      worktreeRoot: join(quiet, "worktrees"),
      scratchRoot: join(quiet, "scratch"),
    };
    for (const directory of Object.values(quietInputs)) mkdirSync(directory, { recursive: true });
    const lock = tidyLock(quietInputs.home);
    const duringPlan: Array<string> = [];
    const host = stubHost({
      ps: ok(""),
      processes: async () => {
        const probe = await acquireKitLock(lock, { waitMs: 0 });
        if (probe.kind === "acquired") releaseKitLock(probe.lock);
        duringPlan.push(probe.kind);
        return [];
      },
    });

    const result = await run({ apply: true, report: false }, quietInputs, host);

    expect(duringPlan).toEqual(["held"]);
    expect(result.lines).toContain("Nothing to tidy.");
    expect(result.exitCode ?? 0).toBe(0);
    const after = await acquireKitLock(lock, { waitMs: 0 });
    expect(after.kind).toBe("acquired");
    if (after.kind === "acquired") releaseKitLock(after.lock);
  });

  // The report reads the process list only on Linux and macOS (buildTidyReport).
  it.skipIf(process.platform === "win32")("releases the lock before the report runs", async () => {
    const quiet = join(sandbox.base, "quiet-report");
    const quietInputs: TidyInputs = {
      home: join(quiet, "home"),
      worktreeRoot: join(quiet, "worktrees"),
      scratchRoot: join(quiet, "scratch"),
    };
    for (const directory of Object.values(quietInputs)) mkdirSync(directory, { recursive: true });
    const lock = tidyLock(quietInputs.home);
    // planTidy reads the processes once, and the report reads them once after it.
    const lockStates: Array<string> = [];
    const host = stubHost({
      ps: ok(""),
      processes: async () => {
        const probe = await acquireKitLock(lock, { waitMs: 0 });
        if (probe.kind === "acquired") releaseKitLock(probe.lock);
        lockStates.push(probe.kind);
        return [];
      },
    });

    await run({ apply: true, report: true }, quietInputs, host);

    expect(lockStates).toEqual(["held", "acquired"]);
  });
});

describe("applyTidy", () => {
  it("fails each container action when the plan carries no local endpoint", async () => {
    const host = stubHost();
    const plan = await planTidy(inputs, host);
    // A plan whose endpoint changed after the check: `localDocker` checks again.
    const tampered: TidyPlan = {
      ...plan,
      actions: plan.actions.filter(
        (action) => action.kind === "remove-worktree" || action.kind === "remove-containers",
      ),
      docker: { kind: "local", endpoint: "ssh://prod" },
    };
    calls.length = 0;

    const outcome = await applyTidy(tampered, inputs, host);

    expect(outcome.failures).toBe(2);
    expect(outcome.lines).toContain(
      `failed worktree ${sandbox.worktrees.merged} with 1 container: docker endpoint ssh://prod is not local`,
    );
    expect(dockerCalls()).toEqual([]);
    expect(existsSync(sandbox.worktrees.merged)).toBe(true);
  });

  it("performs the plan: containers first, then the worktree, and only the selected PID", async () => {
    const host = stubHost();
    const plan = await planTidy(inputs, host);
    calls.length = 0;

    const outcome = await applyTidy(plan, inputs, host);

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

    const [, signal] = await wipOrphanExit;
    if (POSIX) expect(signal).toBe("SIGTERM");
    expect(srvOrphan.exitCode).toBeNull();
    expect(srvOrphan.signalCode).toBeNull();
    expect(busyChild.exitCode).toBeNull();

    expect(existsSync(join(sandbox.scratchRoot, "old-ab12"))).toBe(false);
    expect(existsSync(join(sandbox.scratchRoot, "fresh-cd34"))).toBe(true);
    const log = readFileSync(tidyLogPath(sandbox.home), "utf8");
    expect(log).toContain(`removed worktree ${sandbox.worktrees.merged} with 1 container`);
    expect(log).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ stopped process /m);
  });
});

describe("spawned docks-kit tidy --apply", () => {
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
        const lockPath = tidyApplyLockPath(home);
        const held = await acquireKitLock(lockPath, { waitMs: 0 });
        if (held.kind !== "acquired") throw new Error(`expected a free lock at ${lockPath}`);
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
              DOCKS_KIT_ENGINE: "",
            }),
            timeout: SPAWN_TIMEOUT_MS,
          });

          expect(run.status).toBe(0);
          expect(run.stdout.trim()).toBe(`another docks-kit tidy run holds ${lockPath}`);
          expect(listing()).toEqual(before);
        } finally {
          releaseKitLock(held.lock);
        }
      } finally {
        rmSync(created, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
