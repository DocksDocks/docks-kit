import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { systemError } from "effect/PlatformError";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HostProcess } from "../../src/runtime/exec";
import { planTidy } from "../../src/tidy/plan";
import { defaultTidyHost } from "../../src/tidy/processes";
import { buildTidyReport, type TidyReportSection } from "../../src/tidy/report";
import { measureTempDirectorySizes } from "../../src/tidy/report/shared";
import { memorySection } from "../../src/tidy/report/system";
import {
  createTidyCache,
  type DockerAccess,
  type ProcessRow,
  type TidyHost,
  type TidyInputs,
} from "../../src/tidy/types";
import { createGitSandbox, type GitSandbox } from "../lib/gitSandbox";

const HOUR_MS = 3_600_000;
const WINDOWS = process.platform === "win32";
const LINUX = process.platform === "linux";
const DARWIN = process.platform === "darwin";
const NO_DOCKER: DockerAccess = { kind: "missing", reason: "command not found" };
const LOCAL_ENDPOINT = "unix:///run/stub/docker.sock";

let sandbox: GitSandbox;
let inputs: TidyInputs;
const dockerCalls: Array<ReadonlyArray<string>> = [];

function row(fields: Partial<ProcessRow> & Pick<ProcessRow, "pid">): ProcessRow {
  return {
    ppid: 1,
    ageMs: 13 * HOUR_MS,
    rssKb: 2048,
    comm: "node",
    args: "node server.js",
    cwd: resolve("/w/app"),
    ...fields,
  };
}

/** Rows whose PIDs nothing signals: the report only reads them. */
const ROWS: ReadonlyArray<ProcessRow> = [
  row({ pid: 101, args: "node /w/app/node_modules/.bin/vite --port 5173" }),
  row({
    pid: 102,
    comm: "bun",
    args: "bun /home/u/.omp/plugins/node_modules/example-plugin/server/server.ts",
    cwd: "/home/u/.omp/plugins/node_modules/example-plugin",
  }),
  row({
    pid: 103,
    ppid: 4242,
    comm: "python3",
    args: "python3 -m http.server",
    cwd: "/tmp/tidy-report-test",
  }),
  row({ pid: 104, ageMs: 2 * HOUR_MS, args: "node /w/app/node_modules/.bin/vite" }),
  row({ pid: 105, args: "/opt/google/chrome/chrome_crashpad_handler --monitor-self" }),
  row({
    pid: 106,
    ppid: 4242,
    comm: "omp daemon brok",
    args: "/home/u/.local/share/tern/omp/versions/18.12.4 __omp_worker_daemon_broker",
    cwd: "/tmp",
  }),
];

function stubHost(processes: ReadonlyArray<ProcessRow> | undefined): TidyHost {
  const real = Effect.runSync(defaultTidyHost.pipe(Effect.provide(HostProcess.layer)));
  const missing = { code: null, stdout: "", stderr: "", missing: true };
  return {
    git: real.git,
    docker: (args) =>
      Effect.sync(() => {
        dockerCalls.push(args);
        return { code: 0, stdout: "Build Cache\t8.9GB\t5.2GB\n", stderr: "", missing: false };
      }),
    dockerEndpoint: () => Effect.succeed(missing),
    run: () => Effect.succeed(missing),
    processes: () => Effect.succeed(processes),
    now: () => Date.now(),
  };
}

/** Build the report with the Bun services, as the CLI does. */
function report(
  host: TidyHost,
  docker: DockerAccess,
  scope: TidyInputs = inputs,
): Promise<ReadonlyArray<TidyReportSection>> {
  return Effect.runPromise(
    buildTidyReport(scope, host, docker).pipe(Effect.provide(BunServices.layer)),
  );
}

function sectionLines(
  sections: ReadonlyArray<TidyReportSection>,
  title: string,
): ReadonlyArray<string> {
  return sections.find((section) => section.title === title)?.lines ?? [];
}

beforeAll(() => {
  sandbox = createGitSandbox();
  inputs = {
    home: sandbox.home,
    worktreeRoot: sandbox.worktreeRoot,
    scratchRoot: sandbox.scratchRoot,
  };
});

afterAll(() => {
  sandbox.dispose();
});

describe("buildTidyReport", () => {
  it.runIf(WINDOWS)("reports that Windows is not supported", async () => {
    expect(await report(stubHost(ROWS), NO_DOCKER)).toEqual([
      { title: "Report", lines: ["docks-kit tidy --report supports Linux and macOS"] },
    ]);
  });

  it.skipIf(WINDOWS)(
    "lists old orphaned tools and old processes in temporary directories",
    async () => {
      const sections = await report(stubHost(ROWS), NO_DOCKER);
      const lines = sectionLines(sections, "Processes");
      const pids = lines.map((line) => line.split(" ")[0]);

      // 101: orphaned vite older than 12 h. 103: cwd under /tmp, older than 12 h.
      expect(pids).toContain("101");
      expect(pids).toContain("103");
      // 102: the omp plugin broker. 104: an orphan only 2 h old. 105: a tool
      // directory name (`chrome/`) in the path of a longer program name.
      // 106: an omp worker whose working directory is /tmp.
      expect(pids).not.toContain("102");
      expect(pids).not.toContain("104");
      expect(pids).not.toContain("105");
      expect(pids).not.toContain("106");
      expect(lines.at(-1)).toBe("hint: kill <pid> after you confirm that nothing uses it");
    },
  );

  it.skipIf(WINDOWS)("says when the process list is unavailable", async () => {
    const sections = await report(stubHost(undefined), NO_DOCKER);

    expect(sectionLines(sections, "Processes")).toEqual(["unavailable: process list unavailable"]);
    expect(sectionLines(sections, "Memory")).toContain("unavailable: process list unavailable");
  });

  it.skipIf(WINDOWS)(
    "lists merged branches without a branch that a worktree checks out",
    async () => {
      const lines = sectionLines(await report(stubHost([]), NO_DOCKER), "Git");

      expect(lines).toContain(
        `${sandbox.main}: local branches merged into origin/main (1): ${sandbox.doneBranch}`,
      );
      expect(lines).toContain("hint: git branch -d <branch>");
    },
  );

  it.skipIf(WINDOWS)(
    "retries repositoryWorktrees on a shared cache after a failed planTidy lookup so checked-out branches are not suggested for deletion",
    async () => {
      const cache = createTidyCache();
      const scope: TidyInputs = { ...inputs, repo: sandbox.main };
      const base = stubHost([]);
      let worktreeListCalls = 0;
      const host: TidyHost = {
        ...base,
        git: (args) => {
          if (args[2] === "worktree" && args[3] === "list") {
            worktreeListCalls += 1;
            if (worktreeListCalls === 1) {
              return Effect.succeed({
                code: 128,
                stdout: "",
                stderr: "transient git worktree list failure",
                missing: false,
              });
            }
          }
          return base.git(args);
        },
      };

      const tidyPlan = await Effect.runPromise(
        planTidy(scope, host, cache).pipe(Effect.provide(BunServices.layer)),
      );
      expect(tidyPlan.notes).toContain(`git worktree list failed in ${sandbox.main}`);
      expect(worktreeListCalls).toBe(1);

      const sections = await Effect.runPromise(
        buildTidyReport(scope, host, NO_DOCKER, cache).pipe(Effect.provide(BunServices.layer)),
      );
      const gitLines = sectionLines(sections, "Git");
      expect(worktreeListCalls).toBe(2);
      expect(gitLines.find((line) => line.includes("local branches merged into"))).toBe(
        `${sandbox.main}: local branches merged into origin/main (1): ${sandbox.doneBranch}`,
      );
    },
  );

  it.skipIf(WINDOWS)(
    "omits merged-branch deletion hints while still reporting stashes when git worktree list persistently fails",
    async () => {
      const cache = createTidyCache();
      const scope: TidyInputs = { ...inputs, repo: sandbox.main };
      const base = stubHost([]);
      let worktreeListCalls = 0;
      let mergedBranchStdout = "";
      const host: TidyHost = {
        ...base,
        git: (args) => {
          if (args[2] === "worktree" && args[3] === "list") {
            worktreeListCalls += 1;
            return Effect.succeed({
              code: 128,
              stdout: "",
              stderr: "persistent git worktree list failure",
              missing: false,
            });
          }
          if (args[2] === "stash" && args[3] === "list") {
            return Effect.succeed({
              code: 0,
              stdout: "stash@{0}: WIP on main: 1234567 work\nstash@{1}: On main: 89abcdef more\n",
              stderr: "",
              missing: false,
            });
          }
          if (args[2] === "branch" && args[3] === "--merged") {
            return base.git(args).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  mergedBranchStdout = result.stdout;
                }),
              ),
            );
          }
          return base.git(args);
        },
      };

      const tidyPlan = await Effect.runPromise(
        planTidy(scope, host, cache).pipe(Effect.provide(BunServices.layer)),
      );
      expect(tidyPlan.notes).toContain(`git worktree list failed in ${sandbox.main}`);
      expect(worktreeListCalls).toBe(1);

      const sections = await Effect.runPromise(
        buildTidyReport(scope, host, NO_DOCKER, cache).pipe(Effect.provide(BunServices.layer)),
      );
      const gitLines = sectionLines(sections, "Git");
      expect(worktreeListCalls).toBe(2);
      expect(mergedBranchStdout).toContain(`refs/heads/${sandbox.doneBranch}`);
      expect(gitLines.some((line) => line.includes("local branches merged into"))).toBe(false);
      expect(gitLines).not.toContain("hint: git branch -d <branch>");
      expect(gitLines).toContain(`${sandbox.main}: stash entries: 2`);
    },
  );

  it.skipIf(WINDOWS)(
    "counts merged branches without a detached head or checked-out refs",
    async () => {
      const detached = createGitSandbox();
      try {
        const { git, main, doneBranch } = detached;
        git(main, "switch", "--detach", "--quiet");
        for (const name of ["main", "merged", doneBranch]) git(main, "tag", name);
        const sections = await report(stubHost([]), NO_DOCKER, { ...inputs, repo: main });
        expect(sectionLines(sections, "Git")).toContain(
          `${main}: local branches merged into origin/main (1): ${doneBranch}`,
        );
      } finally {
        detached.dispose();
      }
    },
  );

  it.skipIf(WINDOWS)("counts scheduled jobs without environment settings", async () => {
    const settings = [
      "  # jobs",
      "",
      "SHELL=/bin/sh",
      '\tMAILTO = "ops team"',
      "'JOB NAME'=sync",
      '"LOG NAME" = tidy',
      "",
    ].join("\n");
    const schedule = async (stdout: string) => {
      const host = stubHost([]);
      const sections = await report(
        {
          ...host,
          run: (command, args) =>
            `${command} ${args.join(" ")}` === "crontab -l"
              ? Effect.succeed({ code: 0, stdout, stderr: "", missing: false })
              : host.run(command, args),
        },
        NO_DOCKER,
      );
      return sectionLines(sections, "Scheduled jobs and services");
    };
    expect(await schedule(`${settings}0 1 * * * tool --out=log\n@reboot run\n`)).toEqual([
      "crontab: 2 entries",
    ]);
    expect(await schedule(settings)).toEqual([]);
  });

  it.skipIf(WINDOWS)("never calls Docker through an endpoint that is not local", async () => {
    dockerCalls.length = 0;
    const remote: DockerAccess = { kind: "not-local", endpoint: "ssh://prod" };
    const sections = await report(stubHost([]), remote);

    expect(sectionLines(sections, "Docker")).toEqual([
      "unavailable: docker endpoint ssh://prod is not local",
    ]);
    expect(dockerCalls).toEqual([]);
  });

  it.skipIf(WINDOWS)("puts the verified endpoint first on each Docker call", async () => {
    dockerCalls.length = 0;
    const local: DockerAccess = { kind: "local", endpoint: LOCAL_ENDPOINT };
    const sections = await report(stubHost([]), local);

    expect(sectionLines(sections, "Docker")).toEqual([
      "Build Cache: 8.9GB, reclaimable 5.2GB",
      "hint: docker builder prune --filter until=168h",
    ]);
    expect(dockerCalls.length).toBeGreaterThan(0);
    for (const args of dockerCalls) expect(args.slice(0, 2)).toEqual(["--host", LOCAL_ENDPOINT]);
  });

  it.skipIf(WINDOWS)(
    "gives a section that dies its unavailable line and prints the other sections",
    async () => {
      const local: DockerAccess = { kind: "local", endpoint: LOCAL_ENDPOINT };
      const host: TidyHost = {
        ...stubHost([]),
        docker: () => Effect.die(new Error("docker stub died")),
      };

      const sections = await report(host, local);

      expect(sectionLines(sections, "Docker")).toEqual(["unavailable: docker stub died"]);
      expect(sectionLines(sections, "Git")).toContain(
        `${sandbox.main}: local branches merged into origin/main (1): ${sandbox.doneBranch}`,
      );
    },
  );

  it.runIf(LINUX)(
    "reads trash info entries concurrently and reports the earliest deletion date",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "tidy-trash-"));
      try {
        const files = join(home, ".local", "share", "Trash", "files");
        const info = join(home, ".local", "share", "Trash", "info");
        mkdirSync(files, { recursive: true });
        mkdirSync(info, { recursive: true });
        writeFileSync(
          join(info, "newer.trashinfo"),
          "[Trash Info]\nDeletionDate=2026-05-10T12:00:00\n",
        );
        writeFileSync(
          join(info, "older.trashinfo"),
          "[Trash Info]\nDeletionDate=2025-11-01T08:30:00\n",
        );
        const base = stubHost([]);
        const host: TidyHost = {
          ...base,
          run: (command, args) => {
            if (command === "du" && args.at(-1) === files) {
              return Effect.succeed({
                code: 0,
                stdout: `2048\t${files}\n`,
                stderr: "",
                missing: false,
              });
            }
            if (command === "gsettings") {
              return Effect.succeed({ code: 0, stdout: "false\n", stderr: "", missing: false });
            }
            return base.run(command, args);
          },
        };
        const sections = await report(host, NO_DOCKER, { ...inputs, home });
        expect(sectionLines(sections, "Trash")).toEqual([
          `2.0 MB  ${files}`,
          "oldest item deleted 2025-11-01T08:30:00",
          "hint: gsettings set org.gnome.desktop.privacy remove-old-trash-files true",
        ]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it.runIf(DARWIN)("reports the macOS .Trash size", async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "tidy-trash-darwin-")));
    try {
      const trash = join(home, ".Trash");
      mkdirSync(trash, { recursive: true });
      const base = stubHost([]);
      const host: TidyHost = {
        ...base,
        run: (command, args) =>
          command === "du" && args.at(-1) === trash
            ? Effect.succeed({
                code: 0,
                stdout: `2048\t${trash}\n`,
                stderr: "",
                missing: false,
              })
            : base.run(command, args),
      };
      const sections = await report(host, NO_DOCKER, { ...inputs, home });
      expect(sectionLines(sections, "Trash")).toEqual([`2.0 MB  ${trash}`]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("measureTempDirectorySizes", () => {
  it.skipIf(WINDOWS)(
    "matches single-path du -sk for disjoint sibling directories and skips vanished entries",
    async () => {
      const real = Effect.runSync(defaultTidyHost.pipe(Effect.provide(HostProcess.layer)));
      const base = mkdtempSync(join(tmpdir(), "tidy-du-single-"));
      try {
        const dirA = join(base, "alpha");
        const dirB = join(base, "beta");
        const vanished = join(base, "vanished");
        mkdirSync(dirA);
        mkdirSync(dirB);
        writeFileSync(join(dirA, "a.bin"), Buffer.alloc(64 * 1024, 0x61));
        writeFileSync(join(dirB, "b.bin"), Buffer.alloc(128 * 1024, 0x62));

        const singleA = Number.parseInt(
          spawnSync("du", ["-sk", "--", dirA], { encoding: "utf8" }).stdout,
          10,
        );
        const singleB = Number.parseInt(
          spawnSync("du", ["-sk", "--", dirB], { encoding: "utf8" }).stdout,
          10,
        );
        const duCalls: Array<ReadonlyArray<string>> = [];
        const host: TidyHost = {
          ...real,
          run: (command, args) => {
            if (command === "du") duCalls.push(args);
            return real.run(command, args);
          },
        };

        const sizes = await Effect.runPromise(
          measureTempDirectorySizes([[dirA, vanished, dirB]], host).pipe(
            Effect.provide(BunServices.layer),
          ),
        );

        expect(duCalls).toEqual([
          ["-sk", "--", dirA],
          ["-sk", "--", vanished],
          ["-sk", "--", dirB],
        ]);
        expect(sizes.get(dirA)).toBe(singleA);
        expect(sizes.get(dirB)).toBe(singleB);
        expect(sizes.has(vanished)).toBe(false);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(WINDOWS)(
    "measures newline paths and inaccessible subdirectories identically to single-path du",
    async () => {
      const real = Effect.runSync(defaultTidyHost.pipe(Effect.provide(HostProcess.layer)));
      const base = mkdtempSync(join(tmpdir(), "tidy-du-edge-"));
      const lockedSub = join(base, "locked", "sub");
      try {
        const plain = join(base, "plain");
        const newline = join(base, "line1\nline2");
        const locked = join(base, "locked");
        mkdirSync(plain);
        mkdirSync(newline);
        mkdirSync(lockedSub, { recursive: true });
        writeFileSync(join(plain, "p.txt"), "hello\n");
        writeFileSync(join(newline, "n.txt"), "world\n");
        writeFileSync(join(lockedSub, "s.txt"), "secret\n");
        if (process.getuid?.() !== 0) chmodSync(lockedSub, 0o000);

        const singlePlain = Number.parseInt(
          spawnSync("du", ["-sk", "--", plain], { encoding: "utf8" }).stdout,
          10,
        );
        const singleNewline = Number.parseInt(
          spawnSync("du", ["-sk", "--", newline], { encoding: "utf8" }).stdout,
          10,
        );
        const singleLocked = Number.parseInt(
          spawnSync("du", ["-sk", "--", locked], { encoding: "utf8" }).stdout,
          10,
        );

        const sizes = await Effect.runPromise(
          measureTempDirectorySizes([[plain, newline, locked]], real).pipe(
            Effect.provide(BunServices.layer),
          ),
        );

        expect(sizes.get(plain)).toBe(singlePlain);
        expect(sizes.get(newline)).toBe(singleNewline);
        expect(sizes.get(locked)).toBe(singleLocked);
      } finally {
        chmodSync(lockedSub, 0o700);
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(WINDOWS)(
    "does not undercount sibling directories sharing a hard link or nested paths",
    async () => {
      const real = Effect.runSync(defaultTidyHost.pipe(Effect.provide(HostProcess.layer)));
      const base = mkdtempSync(join(tmpdir(), "tidy-du-hardlink-"));
      try {
        const dirA = join(base, "hardlink-a");
        const dirB = join(base, "hardlink-b");
        const parent = join(base, "parent");
        const child = join(parent, "child");
        mkdirSync(dirA);
        mkdirSync(dirB);
        mkdirSync(child, { recursive: true });
        writeFileSync(join(dirA, "shared.bin"), Buffer.alloc(128 * 1024, 0x61));
        linkSync(join(dirA, "shared.bin"), join(dirB, "shared.bin"));
        writeFileSync(join(child, "nested.bin"), Buffer.alloc(128 * 1024, 0x62));

        const single = (path: string) =>
          Number.parseInt(spawnSync("du", ["-sk", "--", path], { encoding: "utf8" }).stdout, 10);

        const sizes = await Effect.runPromise(
          measureTempDirectorySizes([[dirA, dirB, parent, child]], real).pipe(
            Effect.provide(BunServices.layer),
          ),
        );

        expect(sizes.get(dirA)).toBe(single(dirA));
        expect(sizes.get(dirB)).toBe(single(dirB));
        expect(sizes.get(dirB)).toBeGreaterThanOrEqual(128);
        expect(sizes.get(parent)).toBe(single(parent));
        expect(sizes.get(child)).toBe(single(child));
        expect(sizes.get(child)).toBeGreaterThanOrEqual(128);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(WINDOWS)(
    "fails instead of skipping when lstat returns EACCES or EIO after du failure",
    async () => {
      const failedDu = { code: 1, stdout: "", stderr: "cannot access entry", missing: false };
      const host: TidyHost = {
        ...stubHost([]),
        run: () => Effect.succeed(failedDu),
      };

      for (const [tag, code] of [
        ["PermissionDenied", "EACCES"],
        ["Unknown", "EIO"],
      ] as const) {
        const target = `/tmp/du-${code.toLowerCase()}`;
        const failure = await Effect.runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            return yield* Effect.flip(measureTempDirectorySizes([[target]], host)).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.FileSystem.of({
                  ...fs,
                  lstat: (path) =>
                    path === target
                      ? Effect.fail(
                          systemError({
                            _tag: tag,
                            module: "FileSystem",
                            method: "lstat",
                            pathOrDescriptor: path,
                            cause: Object.assign(new Error(code), { code }),
                          }),
                        )
                      : fs.lstat(path),
                }),
              ),
            );
          }).pipe(Effect.provide(BunServices.layer)),
        );
        expect(failure.message).toBe(`du ${target}: cannot access entry`);
      }
    },
  );

  it.skipIf(WINDOWS)(
    "fails instead of skipping when lstat returns ENOTDIR after du failure",
    async () => {
      const base = mkdtempSync(join(tmpdir(), "tidy-du-enotdir-"));
      try {
        const blocker = join(base, "blocker");
        writeFileSync(blocker, "x\n");
        const target = join(blocker, "child");
        const failedDu = { code: 1, stdout: "", stderr: "not a directory", missing: false };
        const host: TidyHost = {
          ...stubHost([]),
          run: () => Effect.succeed(failedDu),
        };

        const failure = await Effect.runPromise(
          Effect.flip(measureTempDirectorySizes([[target]], host)).pipe(
            Effect.provide(BunServices.layer),
          ),
        );

        expect(failure.message).toBe(`du ${target}: not a directory`);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(WINDOWS)("fails when du is missing from PATH", async () => {
    const missing = { code: null, stdout: "", stderr: "ENOENT", missing: true };
    const host: TidyHost = {
      ...stubHost([]),
      run: () => Effect.succeed(missing),
    };

    const failure = await Effect.runPromise(
      Effect.flip(measureTempDirectorySizes([["/tmp/a"]], host)).pipe(
        Effect.provide(BunServices.layer),
      ),
    );

    expect(failure.message).toBe("du is not on PATH");
  });

  it.runIf(LINUX)("skips df in memorySection when no candidate mount points exist", async () => {
    const runCalls: Array<ReadonlyArray<string>> = [];
    const host: TidyHost = {
      ...stubHost([]),
      run: (command, args) => {
        runCalls.push([command, ...args]);
        return Effect.succeed({ code: 0, stdout: "", stderr: "", missing: false });
      },
    };
    const lines = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* memorySection([], host).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              readFileString: (path) =>
                path === "/proc/meminfo"
                  ? Effect.succeed("SwapTotal:      1024 kB\nSwapFree:        256 kB\n")
                  : fs.readFileString(path),
              lstat: (path) =>
                path === "/tmp" || path === "/dev/shm"
                  ? Effect.fail(
                      systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "lstat",
                        pathOrDescriptor: path,
                        cause: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
                      }),
                    )
                  : fs.lstat(path),
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
    );
    expect(runCalls).toEqual([]);
    expect(lines).toEqual(["swap: 0.8 MB used of 1.0 MB"]);
  });
});
