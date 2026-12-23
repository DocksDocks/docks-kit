import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type * as ChildProcessModule from "node:child_process";
import type * as FsModule from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({
  /**
   * Errors to throw once: the next `call` of `node:fs` on a matching path
   * throws `code`. An "exact" fault matches only `path`; a "prefix" fault
   * matches each path that starts with `path`.
   */
  pending: [] as Array<{ call: string; path: string; code: string; match: "exact" | "prefix" }>,
  /** Each wrapped call and its path, also a call that throws an injected fault. */
  seen: [] as Array<{ call: string; path: string }>,
  virtualFiles: new Set<string>(),
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof FsModule>("node:fs");
  /** Wrap `real` so that a pending fault for `call` on the path throws once. */
  function faulty<Real extends (path: FsModule.PathLike, ...rest: Array<never>) => unknown>(
    call: string,
    real: Real,
  ): Real {
    return new Proxy(real, {
      apply(wrapped, _self: unknown, args: Array<unknown>): unknown {
        const target = String(args[0]);
        faults.seen.push({ call, path: target });
        const index = faults.pending.findIndex(
          (fault) =>
            fault.call === call &&
            (fault.match === "prefix" ? target.startsWith(fault.path) : target === fault.path),
        );
        if (index !== -1) {
          const { code } = faults.pending.splice(index, 1)[0];
          throw Object.assign(new Error(`${code}: injected fault, ${call} '${target}'`), {
            code,
          });
        }
        return Reflect.apply(wrapped, undefined, args);
      },
    });
  }
  return {
    ...actual,
    openSync: faulty("openSync", actual.openSync),
    readFileSync: faulty("readFileSync", actual.readFileSync),
    statSync: new Proxy(actual.statSync, {
      apply(wrapped, _self: unknown, args: Array<unknown>): unknown {
        const target = String(args[0]);
        if (faults.virtualFiles.has(target)) return { isFile: () => true };
        return Reflect.apply(wrapped, undefined, args);
      },
    }),
    unlinkSync: faulty("unlinkSync", actual.unlinkSync),
  };
});

const dockerChecks = vi.hoisted(() => ({
  /**
   * When set, takes each `docker` call of the extension that has a callback
   * in place of a process. `reply` ends the call with exit code 0 and `stdout`.
   */
  answer: undefined as ((reply: (stdout: string) => void) => void) | undefined,
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof ChildProcessModule>("node:child_process");
  function execFile(...call: Array<unknown>): unknown {
    const answer = dockerChecks.answer;
    // run passes the callback fourth, after the arguments and the options.
    const callback = call[3];
    if (call[0] !== "docker" || answer === undefined || typeof callback !== "function") {
      return Reflect.apply(actual.execFile, undefined, call);
    }
    answer((stdout) => {
      Reflect.apply(callback, undefined, [null, stdout, ""]);
    });
    return undefined;
  }
  return { ...actual, execFile };
});

import {
  cleanupCommand,
  creationReminder,
  detectResources,
  stopReminder,
  type HygieneResource,
} from "../../../SoT/.omp/plugin/extensions/hygiene-core.ts";
import {
  matchesTrigger,
  QUOTED_OR_ESCAPED,
  splitShellSegments,
  TRIGGER,
  type DockerTarget,
} from "../../../SoT/.omp/plugin/extensions/hygiene-shell-core.ts";
import { claimSweep, sweepDue } from "../../../SoT/.omp/plugin/extensions/hygiene-sweep-core.ts";
import {
  cliVersionNotice,
  npmInstallVersion,
  resolveDocksKit,
  run,
  runDocksKit,
} from "../../../SoT/.omp/plugin/extensions/docks-kit-cli-core.ts";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  EXTENSIONS_DIR,
  extensionRegistrations,
  type Handler as HarnessHandler,
  type Registrations,
} from "../lib/extensions/harness";
import { createGitSandbox, type GitSandbox } from "../lib/gitSandbox";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const HYGIENE_SWEEP_CORE = join(EXTENSIONS_DIR, "hygiene-sweep-core.ts");
const SOT_DIR = resolve(EXTENSIONS_DIR, "..", "..", "..");
const NON_PRODUCTION_LISTS = [
  {
    file: ".omp/plugin/rules/remote-cleanup.md",
    sentence: /only when its target is named ([^.]+)\./,
  },
  {
    file: ".omp/AGENTS.md",
    sentence: /A remote target is production unless it is named ([^.]+)\./,
  },
] as const;
const KEPT_LIST = /The grant does not answer these questions[^\n]*\n\n([\s\S]*?)\n\n/;
const GLOBAL_KEPT_SENTENCE = /A grant never answers ([^.]+)\./;
const KEPT_ITEM_FORMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/, such as .*$/, ""],
  [/, except .*$/, ""],
  [/\bthe user's\b/, "my"],
  [/\bthe user holds\b/, "I hold"],
];
const HOME = resolve("/h");
const HOUR_MS = 60 * 60 * 1000;
const CONTAINER_ID = "0123456789abcdef".repeat(4);
const SHORT_ID = CONTAINER_ID.slice(0, 12);
const DEFAULT_DAEMON: DockerTarget = { environment: {}, options: [] };
const roots: Array<string> = [];

function keptItems(list: ReadonlyArray<string>): Array<string> {
  return list
    .flatMap((item) => item.split(/, (?:and |or )?/))
    .map((item) => item.trim().replace(/^or /, ""))
    .map((item) => item.charAt(0).toLowerCase() + item.slice(1))
    .sort();
}

function nonProductionNames(file: string, sentence: RegExp): string {
  const names = sentence.exec(readFileSync(join(SOT_DIR, file), "utf8"))?.[1];
  if (names === undefined) {
    throw new Error(`SoT/${file} has no sentence that names the non-production targets`);
  }
  return names;
}

function sandbox(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-hygiene-")));
  roots.push(root);
  return root;
}

function detect(command: string, cwd = "/w", output = "", platform = process.platform) {
  const found = detectResources(command, resolve(cwd), output, HOME, platform);
  const detectedAny =
    found.resources.length > 0 || found.notes.length > 0 || found.stashes.length > 0;
  if (detectedAny) {
    expect(matchesTrigger(command), "add the command word to TRIGGER in hygiene-core.ts").toBe(
      true,
    );
    if (!QUOTED_OR_ESCAPED.test(command)) {
      expect(TRIGGER.test(command), "add the command word to TRIGGER in hygiene-core.ts").toBe(
        true,
      );
    }
  }
  return found;
}

function categories(command: string): Array<string> {
  return detect(command).resources.flatMap((resource) =>
    resource.kind === "other" ? [resource.category] : [],
  );
}

function worktrees(command: string): Array<string> {
  return detect(command).resources.flatMap((resource) =>
    resource.kind === "worktree" ? [resource.path] : [],
  );
}

afterEach(() => {
  faults.pending.length = 0;
  faults.seen.length = 0;
  faults.virtualFiles.clear();
  dockerChecks.answer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("splitShellSegments", () => {
  it("removes quotes and splits on control operators", () => {
    expect(splitShellSegments(`a 'b c' "d\\"e" && f || g; h | i &`)).toEqual([
      { words: ["a", "b c", 'd"e'], background: false },
      { words: ["f"], background: false },
      { words: ["g"], background: false },
      { words: ["h"], background: false },
      { words: ["i"], background: true },
    ]);
  });

  it("keeps a redirection to a file descriptor in the word", () => {
    expect(splitShellSegments("make > log 2>&1 &")).toEqual([
      { words: ["make", ">", "log", "2>&1"], background: true },
    ]);
  });

  it("puts a command substitution before its segment", () => {
    expect(splitShellSegments("S=$(docks-kit scratch new x)")).toEqual([
      { words: ["docks-kit", "scratch", "new", "x"], background: false },
      { words: ["S=$(docks-kit scratch new x)"], background: false },
    ]);
  });

  it("skips a heredoc body", () => {
    expect(splitShellSegments("cat > f <<'EOF'\ndon't run & this\nEOF\necho done")).toEqual([
      { words: ["cat", ">", "f", "<<EOF"], background: false },
      { words: ["echo", "done"], background: false },
    ]);
  });

  it("keeps an empty quoted word and starts no word at a line continuation", () => {
    expect(splitShellSegments(`a '' "" b`)).toEqual([
      { words: ["a", "", "", "b"], background: false },
    ]);
    expect(splitShellSegments("'' && b")).toEqual([
      { words: [""], background: false },
      { words: ["b"], background: false },
    ]);
    expect(splitShellSegments("echo ''#x")).toEqual([{ words: ["echo", "#x"], background: false }]);
    expect(splitShellSegments("a \\\nb")).toEqual([{ words: ["a", "b"], background: false }]);
  });

  it("ends a heredoc with an empty quoted delimiter at the first empty line", () => {
    expect(splitShellSegments("cat << ''\nrm -rf x & y\n\necho done")).toEqual([
      { words: ["cat", "<<", ""], background: false },
      { words: ["echo", "done"], background: false },
    ]);
  });

  it("ignores quoted << and arithmetic << while parsing unquoted heredoc command substitutions", () => {
    expect(splitShellSegments("grep -rn '<<' src\nrm -f /home/docks/*")).toEqual([
      { words: ["grep", "-rn", "<<", "src"], background: false },
      { words: ["rm", "-f", "/home/docks/*"], background: false },
    ]);
    expect(splitShellSegments("(( x = 1 << 2 ))\nrm -f /home/docks/*")).toEqual([
      { words: ["x", "=", "1", "<<", "2"], background: false },
      { words: ["rm", "-f", "/home/docks/*"], background: false },
    ]);
    expect(splitShellSegments("cat <<EOF\n$(git restore .)\nEOF")).toEqual([
      { words: ["cat", "<<EOF"], background: false },
      { words: ["git", "restore", "."], background: false },
    ]);
    expect(splitShellSegments("cat <<'EOF'\n$(git restore .)\nEOF")).toEqual([
      { words: ["cat", "<<EOF"], background: false },
    ]);
  });
  it("excludes && and redirections from TRIGGER while matching every background command", () => {
    const nonTriggering = [
      "git status && git diff",
      "bun test 2>&1",
      "make &>log",
      "make &>>log",
      "cat <&3",
      "echo hi 2>&& echo ok",
      "echo hi && ls && pwd",
      "git commit -m 'hello'",
    ];
    for (const command of nonTriggering) {
      expect(TRIGGER.test(command), command).toBe(false);
      if (!QUOTED_OR_ESCAPED.test(command)) {
        expect(matchesTrigger(command), command).toBe(false);
      }
      expect(detectResources(command, resolve("/w"), "", HOME)).toEqual({
        resources: [],
        notes: [],
        stashes: [],
      });
    }
    const differential = [
      "cmd &",
      "cmd&",
      "make >log 2>&1 &",
      "make > &",
      "make & >log",
      "cmd 'a&b'",
      'cmd "a&b"',
      "cmd a\\&b",
      "cmd \\\n&",
      "echo a >\\\n&",
      "echo a &\\\n>",
      "echo '>'&",
      "cmd && other &",
      "cmd &&&",
      "a&&&b",
      "echo a\\&& echo ok",
      "curl http://h/?a=1\\&& ",
      "echo a\\\\&& echo ok",
      "echo a\\\\\\&& echo ok",
      "npm i typescript -g&&tsc -v",
      "cd app && npm i typescript -g; tsc -v",
      "(cd x && npm i typescript -g)",
      "cd a && bun add foo -g|tail",
      "cd a && pnpm add foo -g 2>&1",
      "cd r && git worktree \\\n add ../wt",
      "git worktree 'add' ../wt && true",
      "git st'ash' push && true",
      "docker r'un' -d alpine",
      "pscale branch \\\n create dev && true",
      "docks-kit scratch \\\n new tmp && true",
      "docks-kit scratch 'new' tmp; echo ok",
      "fly \\\n deploy && true",
      "fly 'deploy' | cat",
      "(cd app && at now)",
      "kubectl 'port'-forward pod/a 8080:80 && true",
      "gh repo 'fork' org/repo && true",
      "npm i typescript '-g'; echo ok",
      "bun add foo -'g' | tail",
      "yarn glo'bal' add foo && true",
      "cargo in'stall' ripgrep; true",
      "fly.exe deploy && echo ok",
      "d'ocker' run -d alpine 2>&1",
      "d\\ocker run -d alpine && true",
      "d'ocker' run -d --name=global alpine 2>&1",
      "gi't' st'ash' push && echo global",
      "git worktree 2>&1 add --detach ../wt HEAD",
      "git worktree 2>&1 'add' --detach ../wt HEAD",
      "docks-kit scratch 2>&1 new demo",
      "pscale branch 2>&1 create db br",
      '"C:\\bin\\a"t now && true',
      '"C:\\bin\\a"\\t now && true',
      '"C:\\bin\\a"\\t now 2>&1',
      `"$(d'ocker' run -d alpine)"`,
      `"$(gi't' st'ash' push)"`,
      `# don't forget\nd"ocker" run -d alpine 2>&1`,
      `# don't forget\ndocker r"un" -d alpine`,
      `# don't forget\ngit st"ash" push && git branch`,
      `cat <<EOF\ndon't\nEOF\nd"ocker" run -d alpine 2>&1`,
    ];
    const ruleSamples = [
      "git worktree add ../wt",
      "docker compose up -d",
      "docker run -d alpine",
      "docks-kit scratch new tmp",
      "mktemp -d",
      "nohup sleep 1",
      "setsid sleep 1",
      "tmux new -d",
      "screen -dm sleep 1",
      "ngrok http 3000",
      "cloudflared tunnel --url http://localhost:3000",
      "kubectl port-forward pod/a 8080:80",
      "ssh -Nf -L 8080:localhost:80 host",
      "kind create cluster",
      "k3d cluster create",
      "minikube start",
      "multipass launch",
      "limactl start",
      "podman machine start",
      "colima start",
      "docker volume create v1",
      "crontab jobs.txt",
      "at now",
      "systemctl --user start svc",
      "systemd-run --user sleep 1",
      "launchctl load job.plist",
      "npm i typescript -g",
      "bun add foo -g",
      "pnpm add foo -g",
      "yarn global add foo",
      "pip install --user pkg",
      "cargo install ripgrep",
      "go install example.com/cmd@latest",
      "vercel",
      "supabase branches create dev",
      "neonctl branches create dev",
      "pscale branch create dev",
      "netlify deploy",
      "wrangler deploy",
      "fly deploy",
      "gh repo fork org/repo",
      "gh codespace create",
      "git stash push",
    ];
    const wrappers = [
      (cmd: string) => `${cmd}&&echo ok`,
      (cmd: string) => `cd app && ${cmd}; echo ok`,
      (cmd: string) => `${cmd}|cat`,
      (cmd: string) => `(cd app && ${cmd})`,
      (cmd: string) => `${cmd} 2>&1`,
      (cmd: string) => `${cmd.replace(" ", " \\\n ")} && true`,
    ];
    for (const command of [
      ...differential,
      ...ruleSamples.flatMap((sample) => wrappers.map((wrap) => wrap(sample))),
    ]) {
      const found = detectResources(command, resolve("/w"), "", HOME);
      const detectedAny =
        found.resources.length > 0 || found.notes.length > 0 || found.stashes.length > 0;
      if (detectedAny) {
        expect(matchesTrigger(command), command).toBe(true);
        if (!QUOTED_OR_ESCAPED.test(command)) expect(TRIGGER.test(command), command).toBe(true);
      }
    }
    expect(detect("cmd &").resources).toHaveLength(1);
    expect(detect("cmd&").resources).toHaveLength(1);
    expect(detect("make >log 2>&1 &").resources).toHaveLength(1);
    expect(detect("echo a\\&& echo ok").resources).toHaveLength(1);
    expect(detect("curl http://h/?a=1\\&& ").resources).toHaveLength(1);
    expect(detect("npm i typescript -g&&tsc -v").resources).toHaveLength(1);
    expect(detect("cd app && npm i typescript -g; tsc -v").resources).toHaveLength(1);
    expect(detect("(cd x && npm i typescript -g)").resources).toHaveLength(1);
    expect(detect("cd a && bun add foo -g|tail").resources).toHaveLength(1);
    expect(detect("cd r && git worktree \\\n add ../wt").resources).toHaveLength(1);
    expect(detect("git worktree 'add' ../wt && true").resources).toHaveLength(1);
    expect(detect("git st'ash' push && true").stashes).toHaveLength(1);
    expect(detect("docker r'un' -d alpine", "/w", `${CONTAINER_ID}\n`).resources).toHaveLength(1);
    expect(TRIGGER.test("fly.exe deploy && echo ok")).toBe(true);
    expect(detect("fly.exe deploy && echo ok").resources).toHaveLength(1);
    expect(detect("d'ocker' run -d alpine 2>&1", "/w", `${CONTAINER_ID}\n`).resources).toHaveLength(
      1,
    );
    expect(detect("d\\ocker run -d alpine && true").notes.length).toBeGreaterThan(0);
    expect(
      detect("d'ocker' run -d --name=global alpine 2>&1", "/w", `${CONTAINER_ID}\n`).resources,
    ).toHaveLength(1);
    expect(detect("gi't' st'ash' push && echo global").stashes).toHaveLength(1);
  });
});

describe("detectResources", () => {
  it("finds a worktree relative to the working directory", () => {
    expect(detect("git worktree add -b feat ../wt main", "/r/main").resources).toEqual([
      { kind: "worktree", path: resolve("/r/main", "../wt") },
    ]);
  });

  it("finds a worktree with git -C", () => {
    expect(detect("git -C /r/main worktree add /w/x").resources).toEqual([
      { kind: "worktree", path: resolve("/w/x") },
    ]);
  });

  it("follows cd before a worktree add", () => {
    expect(detect("cd /a && git worktree add b").resources).toEqual([
      { kind: "worktree", path: resolve("/a", "b") },
    ]);
  });

  it("treats --orphan as a flag", () => {
    expect(detect("git worktree add --orphan -b fresh ../o").resources).toEqual([
      { kind: "worktree", path: resolve("/w", "../o") },
    ]);
  });

  it("gives a generic note for a worktree path that is not literal", () => {
    const result = detect('git worktree add "$WT"');
    expect(result.resources).toEqual([]);
    expect(result.notes).toEqual([
      "You created a git worktree. When the task no longer needs it, run `git worktree remove -- <path>`.",
    ]);
  });

  it("ignores git worktree list", () => {
    expect(detect("git worktree list")).toEqual({ resources: [], notes: [], stashes: [] });
  });

  it("finds a compose project from its first file", () => {
    const [resource] = detect("docker compose -f /x/docker-compose.yml up -d").resources;
    expect(resource?.kind).toBe("compose");
    if (resource?.kind !== "compose") return;
    expect(resource.workingDir).toBe(resolve("/x"));
    if (process.platform !== "win32") {
      expect(resource.down).toContain("-f /x/docker-compose.yml down");
    }
  });

  it("finds a compose project in the working directory", () => {
    const [resource] = detect("docker compose up -d", "/w").resources;
    expect(resource?.kind).toBe("compose");
    if (resource?.kind !== "compose") return;
    expect(resource.workingDir).toBe(resolve("/w"));
    expect(resource.down).toMatch(/^docker compose --project-directory .+ down$/);
  });

  it("finds a detached container from its id", () => {
    const result = detect("docker run -d --rm img", "/w", `${CONTAINER_ID}\n`);
    expect(result.resources).toEqual([
      { kind: "container", id: SHORT_ID, down: `docker stop ${SHORT_ID}`, docker: DEFAULT_DAEMON },
    ]);
    expect(result.notes).toEqual([]);
  });

  it("finds the id of a detached container that omp follows with a wall-time notice", () => {
    const output = `${CONTAINER_ID}\n\n\nWall time: 1.2 seconds`;
    expect(detect("docker run -d --rm img", "/w", output).resources).toEqual([
      { kind: "container", id: SHORT_ID, down: `docker stop ${SHORT_ID}`, docker: DEFAULT_DAEMON },
    ]);
  });

  it.each([
    "docker run -d --rm img 2>&1",
    "docker run -d --rm img 2>/dev/null",
    "docker run -d --rm img 2> err.log",
    "docker run -d --rm img 2>>err.log",
    "2>/dev/null docker run -d --rm img",
    "2> err.log docker run -d --rm img",
  ])("finds the id when %s redirects only standard error", (command) => {
    expect(detect(command, "/w", `${CONTAINER_ID}\n`).resources).toEqual([
      { kind: "container", id: SHORT_ID, down: `docker stop ${SHORT_ID}`, docker: DEFAULT_DAEMON },
    ]);
  });

  it.each([
    "docker run -d img > /dev/null; docker inspect -f '{{.Id}}' other",
    "docker inspect -f '{{.Id}}' other || docker run -d --rm img",
    "docker run -d --rm img > id.txt",
    "env docker run -d --rm img",
    "docker run -d --rm img >&2",
    "docker run -d --rm img 1>/dev/null",
    "docker run -d --rm img &>run.log",
    "docker run -d --rm img 2>/dev/null</dev/null",
    "docker run -d --rm img 2>&1>run.log",
    "docker run -d --rm img 2>err.log<<EOF\nx\nEOF",
    "docker run -d --rm img 2>|err.log",
    "2>/dev/null env docker run -d --rm img",
  ])("does not take a container id from output that the run does not own: %s", (command) => {
    const result = detect(command, "/w", `${CONTAINER_ID}\n`);
    expect(result.resources).toEqual([]);
    expect(result.notes).toContain(
      "You created a detached container. When the task no longer needs it, run `docker stop <id>`.",
    );
  });

  it("asks for --rm on docker run", () => {
    expect(detect("docker run img").notes).toEqual([
      "Add `--rm` to `docker run` so that Docker removes the container when it stops.",
    ]);
  });

  it("finds a scratch directory from the output", () => {
    const path = "/h/.cache/docks-kit/scratch/eval-ab12";
    expect(detect("docks-kit scratch new eval", "/w", `${path}\n`).resources).toEqual([
      { kind: "scratch", path },
    ]);
  });

  it.each([
    ["docks-kit scratch new eval 2>/dev/null", "scratch"],
    ["mktemp 2>/dev/null", "tempFile"],
    ["2>/dev/null mktemp -d", "tempDir"],
  ])("finds the path when %s redirects only standard error", (command, kind) => {
    const path = join(tmpdir(), "tmp.E");
    expect(detect(command, "/w", `${path}\n`).resources).toEqual([{ kind, path }]);
  });

  it("finds a mktemp directory and points to the scratch tools", () => {
    const path = join(tmpdir(), "tmp.X");
    const result = detect("mktemp -d", "/w", `${path}\n`);
    expect(result.resources).toEqual([{ kind: "tempDir", path }]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain("scratch_new");
    expect(result.notes[0]).toContain("docks-kit scratch new");
  });

  it("finds a mktemp file, but not a dry-run name, and points to the scratch tools", () => {
    const path = join(tmpdir(), "tmp.Y");
    const result = detect("mktemp", "/w", `${path}\n`);
    expect(result.resources).toEqual([{ kind: "tempFile", path }]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain("scratch_new");
    expect(detect("mktemp -u", "/w", `${join(tmpdir(), "tmp.Z")}\n`)).toEqual({
      resources: [],
      notes: [],
      stashes: [],
    });
  });

  it.each(["mktemp -du", "mktemp -d --dry-run", "mktemp --directory -u"])(
    "records nothing for %s, a dry run that creates nothing",
    (command) => {
      expect(detect(command, "/w", "/tmp/tmp.Z\n")).toEqual({
        resources: [],
        notes: [],
        stashes: [],
      });
    },
  );

  it("names a temporary file when the mktemp path is not in the output", () => {
    const result = detect("f=$(mktemp)");
    expect(result.resources).toEqual([]);
    const fileNote = result.notes.find((note) => note.includes("a temporary file"));
    expect(fileNote).toContain("docks-kit scratch remove <path>");
  });

  it("does not take another command's output for a captured mktemp file", () => {
    const other = join(tmpdir(), "other-task");
    const result = detect(`f=$(mktemp); printf '%s\\n' "$OTHER"`, "/w", `${other}\n`);
    expect(result.resources).toEqual([]);
    const fileNote = result.notes.find((note) => note.includes("a temporary file"));
    expect(fileNote).toContain("docks-kit scratch remove <path>");
  });

  it("does not take another command's output for a captured scratch directory", () => {
    const other = join(tmpdir(), "other-task");
    const result = detect('S=$(docks-kit scratch new x); echo "$OTHER"', "/w", `${other}\n`);
    expect(result.resources).toEqual([]);
    expect(result.notes.some((note) => note.includes("scratch directory"))).toBe(true);
  });

  it.each([
    ["mktemp > >(sed 's@.*@/tmp/other-task@')", "a temporary file"],
    ["docks-kit scratch new x > >(sed 's@.*@/tmp/other-task@')", "a scratch directory"],
  ])("does not take redirected output for %s", (command, noun) => {
    const result = detect(command, "/w", `${join(tmpdir(), "other-task")}\n`);
    expect(result.resources).toEqual([]);
    expect(result.notes.some((note) => note.includes(noun))).toBe(true);
  });

  it.each([
    "mktemp --suffix -upload",
    "mktemp --s -upload",
    "mktemp --suffix -dir",
    "mktemp -- -dXXXXXX",
  ])("reads the options of %s, not an option value or the template", (command) => {
    const path = join(tmpdir(), "tmp.V");
    expect(detect(command, "/w", `${path}\n`).resources).toEqual([{ kind: "tempFile", path }]);
  });

  it("reads the -t prefix of macOS mktemp as a value", () => {
    const path = join(tmpdir(), "upload.V");
    const result = detect("mktemp -tupload", "/w", `${path}\n`, "darwin");
    expect(result.resources).toEqual([{ kind: "tempFile", path }]);
  });

  it("does not take the output of a command that a wrapper runs", () => {
    const result = detect(
      `env -a mktemp printf '%s\\n' "$OTHER"`,
      "/w",
      `${join(tmpdir(), "other-task")}\n`,
    );
    expect(result.resources).toEqual([]);
    expect(result.notes.some((note) => note.includes("temporary file"))).toBe(false);
  });

  it.each([
    "env -S true git worktree add /tmp/existing",
    "env -C /srv/new docker compose up -d",
    "env --chdir /srv/new docker compose up -d",
    "sudo -D /srv/new docker compose up -d",
    "sudo -i docker compose up -d",
  ])(
    "records nothing for %s, whose wrapper option can change the command or its directory",
    (command) => {
      expect(detect(command, "/srv/old").resources).toEqual([]);
    },
  );

  it.each([
    ["npm run dev &", "background process"],
    ["nohup srv", "background process"],
    ["kind create cluster", "cluster or virtual machine"],
    ["ssh -fN -L 5432:db:5432 host", "tunnel"],
    ["bun add -g x", "global install"],
    ["supabase branches create t", "remote resource"],
    ["disown -h %1", "background process"],
  ])("puts %s in the category %s", (command, category) => {
    expect(categories(command)).toEqual([category]);
  });

  it.each([
    ["git stash", "/w"],
    ["git stash push -q -m x", "/w"],
    ["git -C /r stash push -q", "/r"],
    ["cd /a && git stash save x", "/a"],
  ])("gives the directory of %s as a stash directory and records no resource", (command, dir) => {
    const result = detect(command);
    expect(result.stashes).toEqual([resolve(dir)]);
    expect(result.resources).toEqual([]);
  });

  it.each(["git stash list", "git stash pop", "git stash drop", 'cd "$X" && git stash'])(
    "gives no stash directory for %s",
    (command) => {
      expect(detect(command)).toEqual({ resources: [], notes: [], stashes: [] });
    },
  );
});

describe("Docker daemon targets", () => {
  function compose(command: string): Extract<HygieneResource, { kind: "compose" }> | undefined {
    const [resource] = detect(command).resources;
    return resource?.kind === "compose" ? resource : undefined;
  }

  function container(command: string): Extract<HygieneResource, { kind: "container" }> | undefined {
    const [resource] = detect(command, "/w", `${CONTAINER_ID}\n`).resources;
    return resource?.kind === "container" ? resource : undefined;
  }

  it.each([
    ["docker --context dev compose -p app up -d", ["--context", "dev"]],
    ["docker -c dev compose -p app up -d", ["--context", "dev"]],
    ["docker --context=dev compose -p app up -d", ["--context", "dev"]],
    ["docker -l debug --host=ssh://u@h compose -p app up -d", ["--host", "ssh://u@h"]],
    [
      "docker --tlsverify -H tcp://h:2376 compose -p app up -d",
      ["--tlsverify", "--host", "tcp://h:2376"],
    ],
  ])("keeps the daemon options of %s", (command, options) => {
    const resource = compose(command);
    expect(resource?.docker).toEqual({ environment: {}, options });
    expect(resource?.down.startsWith(`docker ${options.join(" ")} compose -p app `)).toBe(true);
  });

  it("keeps a DOCKER_CONTEXT assignment and an exported DOCKER_HOST", () => {
    expect(compose("DOCKER_CONTEXT=dev docker compose -p app up -d")?.down).toMatch(
      /^DOCKER_CONTEXT=dev docker compose -p app /,
    );
    expect(compose("export DOCKER_HOST=ssh://u@h && docker compose -p app up -d")?.docker).toEqual({
      environment: { DOCKER_HOST: "ssh://u@h" },
      options: [],
    });
  });

  it("records nothing when env -u removes a daemon variable", () => {
    const command =
      "export DOCKER_HOST=ssh://u@h && env -u DOCKER_HOST docker compose -p app up -d";
    expect(detect(command).resources).toEqual([]);
  });

  it.each([
    'name=DOCKER_HOST; export DOCKER_HOST=ssh://u@h; env -u "$name" docker compose -p app up -d',
    'name=DOCKER_HOST; export DOCKER_HOST=ssh://u@h; env --unset "$name" docker compose -p app up -d',
  ])("records nothing for %s, whose unset variable is not literal", (command) => {
    expect(detect(command).resources).toEqual([]);
  });

  it.each([
    "sudo docker compose -p app up -d",
    "export DOCKER_HOST=ssh://u@h && sudo docker compose -p app up -d",
    "DOCKER_HOST=ssh://u@h sudo DOCKER_CONTEXT=dev docker compose -p app up -d",
  ])("records nothing for %s, whose daemon the sudoers policy selects", (command) => {
    expect(detect(command).resources).toEqual([]);
  });

  const GENERIC_COMPOSE_NOTES = detect('docker --context "$CTX" compose -p app up -d').notes;

  it.each([
    'name=DOCKER_HOST; export DOCKER_HOST=ssh://dev; unset "$name"',
    "export DOCKER_HOST=ssh://dev; export -n DOCKER_HOST",
    'v=DOCKER_HOST; export "$v=ssh://dev"',
    "DOCKER_HOST=ssh://dev; export DOCKER_HOST",
    "export DOCKER_HOST=ssh://dev; unset -f DOCKER_HOST",
    "declare -x DOCKER_HOST=ssh://dev",
    "source env.sh",
    ". env.sh",
    'eval "$cmd"',
    "source env.sh; export DOCKER_HOST=ssh://dev",
  ])("records no stack and gives the generic note after %s", (before) => {
    const result = detect(`${before}; docker compose -p app up -d`);
    expect(result.resources).toEqual([]);
    expect(result.notes).toEqual(GENERIC_COMPOSE_NOTES);
  });

  it.each([
    "export DOCKER_HOST=ssh://dev; unset -v DOCKER_HOST",
    "export DOCKER_HOST=ssh://dev; unset DOCKER_HOST",
    'export PATH="/x:$PATH"',
    'local dir="$1"',
  ])("records the stack on the local daemon after %s", (before) => {
    expect(compose(`${before}; docker compose -p app up -d`)?.docker).toEqual(DEFAULT_DAEMON);
  });

  it("repeats the daemon options in the cleanup of a detached container", () => {
    expect(container("docker -H ssh://u@h run -d img")?.down).toBe(
      `docker --host ssh://u@h stop ${SHORT_ID} && docker --host ssh://u@h rm ${SHORT_ID}`,
    );
    expect(container("DOCKER_HOST=ssh://u@h docker run -d --rm img")).toEqual({
      kind: "container",
      id: SHORT_ID,
      down: `DOCKER_HOST=ssh://u@h docker stop ${SHORT_ID}`,
      docker: { environment: { DOCKER_HOST: "ssh://u@h" }, options: [] },
    });
  });

  it("records the same project on two daemons as two resources", () => {
    const result = detect("docker compose up -d; docker --context dev compose up -d");
    expect(result.resources).toHaveLength(2);
  });

  it("gives a generic note when the daemon is not literal", () => {
    const result = detect('docker --context "$CTX" compose up -d');
    expect(result.resources).toEqual([]);
    expect(result.notes).toHaveLength(1);
  });
});

describe("subshell scopes", () => {
  it("keeps a cd inside parentheses in the subshell", () => {
    expect(worktrees("(cd /a); git worktree add wt")).toEqual([resolve("/w", "wt")]);
  });

  it("applies a cd inside parentheses to later commands of the same subshell", () => {
    expect(worktrees("(cd /a && git worktree add wt)")).toEqual([resolve("/a", "wt")]);
  });

  it("keeps a cd inside a command substitution in the substitution", () => {
    expect(worktrees("x=$(cd /a; pwd); git worktree add wt")).toEqual([resolve("/w", "wt")]);
    expect(worktrees("x=`cd /a`; git worktree add wt")).toEqual([resolve("/w", "wt")]);
  });

  it("shares the outer scope with a brace group", () => {
    expect(worktrees("{ cd /a; }; git worktree add wt")).toEqual([resolve("/a", "wt")]);
  });

  it("starts a subshell from the directory of its parent", () => {
    expect(worktrees("cd /a; (cd b; (git worktree add wt)); git worktree add top")).toEqual([
      resolve("/a", "b", "wt"),
      resolve("/a", "top"),
    ]);
  });

  it("keeps an unknown Docker environment inside a subshell", () => {
    expect(detect('(unset "$n"); docker compose -p app up -d').resources).toEqual([
      expect.objectContaining({ kind: "compose", docker: DEFAULT_DAEMON }),
    ]);
  });

  it("applies an unknown Docker environment to later commands of the same subshell", () => {
    expect(detect('(unset "$n"; docker compose -p app up -d)').resources).toEqual([]);
  });
});

describe("setup commands that may not run", () => {
  const WORKTREE_NOTE =
    "You created a git worktree. When the task no longer needs it, run `git worktree remove -- <path>`.";

  it.each([
    "true || cd /a; git worktree add wt",
    "false && cd /a; git worktree add wt",
    "cd /a | true; git worktree add wt",
    "cd /a & git worktree add wt",
    "if false; then cd /a; fi; git worktree add wt",
    "f() { cd /a; }; git worktree add wt",
    "case x in y) cd /a;; esac; git worktree add wt",
    "x=$(true || cd /a; git worktree add wt)",
    "! cd /missing && git worktree add wt",
    "true ||\n  cd /a\ngit worktree add wt",
    "false &&\n  cd /a\ngit worktree add wt",
    "(true;) || cd /a; git worktree add wt",
    "(true;) | cd /a; git worktree add wt",
    "time ! cd /missing && git worktree add wt",
    "f () { cd /a; }; git worktree add wt",
    "(\n  false\n) || cd /a\ngit worktree add wt",
    "(false;) && cd /a; git worktree add wt",
    "echo '>'| cd /a; git worktree add wt",
    "true '>'|| cd /a; git worktree add wt",
    "echo \\>| cd /a; git worktree add wt",
  ])("gives the generic note when the cd of %s may not run", (command) => {
    const result = detect(command);
    expect(result.resources).toEqual([]);
    expect(result.notes).toContain(WORKTREE_NOTE);
  });

  it.each([
    "true || export DOCKER_HOST=ssh://dev; docker compose -p app up -d",
    "export DOCKER_HOST=ssh://dev; true || unset DOCKER_HOST; docker compose -p app up -d",
    "false || unset DOCKER_HOST; docker compose -p app up -d",
  ])("records no stack when the daemon of %s may not be set", (command) => {
    const result = detect(command);
    expect(result.resources).toEqual([]);
    expect(result.notes).toEqual(detect('docker --context "$CTX" compose -p app up -d').notes);
  });

  it("keeps the daemon when an export that may not run changes no daemon variable", () => {
    expect(detect("true || export FOO=1; docker compose -p app up -d").resources).toEqual([
      expect.objectContaining({ kind: "compose", docker: DEFAULT_DAEMON }),
    ]);
  });

  it.each([
    ["cd /a && git worktree add b\n", resolve("/a", "b")],
    ["cd /a &&\n  git worktree add b", resolve("/a", "b")],
    ["git worktree add wt || true", resolve("/w", "wt")],
    ["x=$(a || b); cd /c; git worktree add wt", resolve("/c", "wt")],
    ["true || cd .; git worktree add wt", resolve("/w", "wt")],
    ["# setup\ncd /a && git worktree add wt", resolve("/a", "wt")],
    ["\ncd /a && git worktree add wt", resolve("/a", "wt")],
    ["(\n  cd /a && git worktree add wt\n)", resolve("/a", "wt")],
    ["cd /a && git worktree add wt && npm run dev &", resolve("/a", "wt")],
    ["cd /a && git commit -m 'feat(' && git worktree add wt", resolve("/a", "wt")],
    ["cd /a && time (make) && git worktree add wt", resolve("/a", "wt")],
    ["echo x >| f; cd /a; git worktree add wt", resolve("/a", "wt")],
    ['cd /a; echo "x">|file; git worktree add wt', resolve("/a", "wt")],
    ["cd /a; echo \\x>|file; git worktree add wt", resolve("/a", "wt")],
  ])("keeps the directory of %s", (command, path) => {
    expect(worktrees(command)).toEqual([path]);
  });
});

describe("reminders", () => {
  const resources: Array<HygieneResource> = [
    { kind: "worktree", path: "/w/feat" },
    {
      kind: "compose",
      workingDir: "/w/feat",
      down: "docker compose --project-directory /w/feat down",
      docker: DEFAULT_DAEMON,
    },
    {
      kind: "container",
      id: "0123456789ab",
      down: "docker stop 0123456789ab",
      docker: DEFAULT_DAEMON,
    },
    { kind: "scratch", path: "/h/.cache/docks-kit/scratch/a b" },
    { kind: "tempDir", path: "/tmp/tmp.X" },
    { kind: "tempFile", path: "/tmp/tmp.Y" },
    {
      kind: "stash",
      directory: "/w/feat",
      gitDir: "/w/.git",
      id: "0123456789abcdef0123456789abcdef01234567",
      shortId: "0123456",
      message: "On main: wip",
    },
  ];
  const other: HygieneResource = {
    kind: "other",
    category: "background process",
    command: "npm run dev",
    hint: "Stop it before your final answer, or start it as a named bash service.",
  };

  it("quotes a path with a space", () => {
    expect(cleanupCommand(resources[3])).toBe(
      "docks-kit scratch remove '/h/.cache/docks-kit/scratch/a b'",
    );
  });

  it("names the cleanup command in a creation reminder", () => {
    expect(creationReminder(resources[0])).toBe(
      "You created the worktree /w/feat. When the task no longer needs it, run `git worktree remove -- /w/feat`.",
    );
    expect(creationReminder(other)).toBe(
      "This command created a background process (`npm run dev`). Stop it before your final answer, or start it as a named bash service.",
    );
  });

  it("names a temporary file and its cleanup command in a creation reminder", () => {
    const reminder = creationReminder({ kind: "tempFile", path: "/tmp/tmp.Y" });
    expect(reminder).toContain("the temporary file /tmp/tmp.Y");
    expect(reminder).toContain("`docks-kit scratch remove /tmp/tmp.Y`");
  });

  it("lists every cleanup command and the keep sentence at stop", () => {
    const text = stopReminder(resources, [other]);
    for (const resource of resources) expect(text).toContain(cleanupCommand(resource));
    expect(text).toContain("These resources from this session still exist:");
    expect(text).toContain(
      "These commands from this session may have left something running, installed, or created:",
    );
    expect(text).toContain("- background process: `npm run dev` (Stop it before");
    expect(text.split("\n").at(-1)).toBe(
      "Remove each resource that the task no longer needs. Keep a resource only when the user asked for it or a later step needs it, and name it with the reason in your final answer. Never stop or delete a production resource without an ask in the main session.",
    );
  });

  it("names the production rule at stop and for a remote resource", () => {
    expect(stopReminder([], [other])).toContain(
      "Never stop or delete a production resource without an ask in the main session.",
    );
    const [remote] = detect("supabase branches create t").resources;
    const hint = remote?.kind === "other" ? remote.hint : "";
    expect(hint).toContain("For a production target, ask the user first.");
    for (const { file, sentence } of NON_PRODUCTION_LISTS) {
      expect(
        hint,
        `the remote hint of hygiene-core.ts and SoT/${file} name the same non-production targets`,
      ).toContain(`only when its target is ${nonProductionNames(file, sentence)},`);
    }
  });

  it("keeps the non-production target names only in the rule, the global guidance, and the remote hint", () => {
    const [rule] = NON_PRODUCTION_LISTS;
    const names = nonProductionNames(rule.file, rule.sentence).split(/, (?:or )?/);
    const longestName = names.reduce((longest, name) =>
      name.length > longest.length ? name : longest,
    );
    const anyName = `\`?\\b(?:${names.join("|")})\\b\`?`;
    const copy = new RegExp(
      `\\b${longestName}\\b|${anyName}(?:,| or| and|, or|, and) ${anyName}`,
      "i",
    );
    const holders = readdirSync(SOT_DIR, { recursive: true, encoding: "utf8" })
      .filter((entry) => statSync(join(SOT_DIR, entry)).isFile())
      .filter((entry) => copy.test(readFileSync(join(SOT_DIR, entry), "utf8")))
      .map((entry) => entry.split("\\").join("/"))
      .sort();
    expect(
      holders,
      "the remote-cleanup rule owns the non-production target names in the plugin; SoT/.omp/AGENTS.md and the remote hint of hygiene-core.ts repeat them: point every other text to rule://remote-cleanup",
    ).toEqual([
      ".omp/AGENTS.md",
      ".omp/plugin/extensions/hygiene-core.ts",
      ".omp/plugin/rules/remote-cleanup.md",
    ]);
  });

  it("keeps the kept questions of the global guidance equal to the kept list of the contract", () => {
    const grants = readFileSync(
      join(SOT_DIR, ".omp/plugin/skills/plan-manager/references/contract-grants.md"),
      "utf8",
    );
    const contractList = KEPT_LIST.exec(grants)?.[1]
      ?.split(/^- /m)
      .map((item) => item.replace(/\s+/g, " ").trim().replace(/\.$/, ""))
      .filter((item) => item !== "")
      .map((item) =>
        KEPT_ITEM_FORMS.reduce((text, [form, value]) => text.replace(form, value), item),
      );
    const globalList = GLOBAL_KEPT_SENTENCE.exec(
      readFileSync(join(SOT_DIR, ".omp/AGENTS.md"), "utf8"),
    )?.[1];
    expect(contractList, "contract-grants.md has no list of kept questions").toBeDefined();
    expect(
      globalList,
      "SoT/.omp/AGENTS.md has no sentence that starts with A grant never answers",
    ).toBeDefined();
    expect(
      keptItems([globalList ?? ""]),
      "the A grant never answers sentence of SoT/.omp/AGENTS.md and the kept list of contract-grants.md name the same questions: change the copy in AGENTS.md",
    ).toEqual(keptItems(contractList ?? []));
  });
});

describe("sweep scheduling", () => {
  it("is due without a stamp and after 12 hours", () => {
    const now = Date.now();
    expect(sweepDue(undefined, now)).toBe(true);
    expect(sweepDue(now - 11 * HOUR_MS, now)).toBe(false);
    expect(sweepDue(now - 12 * HOUR_MS, now)).toBe(true);
  });

  /**
   * Each child imports the hygiene core, prints `ready`, waits for one line on
   * stdin, calls claimSweep, and prints the result. The core path comes
   * from argv, so the child imports it dynamically. The children run on Bun,
   * which loads the TypeScript module without a build step.
   */
  const CHILD_SOURCE = [
    'import { pathToFileURL } from "node:url";',
    "const [core, cacheDir] = process.argv.slice(2);",
    "const { claimSweep } = await import(pathToFileURL(core).href);",
    'process.stdin.once("data", () => {',
    "  const result = `${claimSweep(cacheDir, Date.now())}\\n`;",
    "  // Exit only after the pipe has the result; an early exit can drop it.",
    "  process.stdout.write(result, () => process.exit(0));",
    "});",
    'process.stdout.write("ready\\n");',
  ].join("\n");

  /** Starts `count` children together on one start barrier and returns their results. */
  async function raceClaims(cacheDir: string, count: number): Promise<Array<string>> {
    const script = join(sandbox(), "claim-child.mjs");
    writeFileSync(script, CHILD_SOURCE);
    const children = Array.from({ length: count }, () =>
      spawn(BUN_RUNTIME, [script, HYGIENE_SWEEP_CORE, cacheDir], {
        stdio: ["pipe", "pipe", "inherit"],
      }),
    );
    try {
      const outputs = children.map(() => "");
      // `close` comes after the stdout stream ends; `exit` can come before the last chunk.
      const closed = children.map((child) => {
        const { promise, resolve: done } = Promise.withResolvers<void>();
        child.on("close", () => done());
        return promise;
      });
      const ready = children.map((child, index) => {
        const { promise, resolve: done } = Promise.withResolvers<void>();
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          outputs[index] += chunk;
          if (outputs[index].includes("ready\n")) done();
        });
        return Promise.race([promise, closed[index]]);
      });
      await Promise.all(ready);
      for (const child of children) child.stdin.write("go\n");
      await Promise.all(closed);
      return outputs.map((output) => output.replace("ready\n", "").trim());
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    }
  }

  function makeStale(path: string, nowMs: number): void {
    writeFileSync(path, "1 stale-token");
    const twoMinutesAgo = (nowMs - 2 * 60 * 1000) / 1000;
    utimesSync(path, twoMinutesAgo, twoMinutesAgo);
  }

  it("lets exactly one of eight processes start the sweep", async () => {
    const cacheDir = join(sandbox(), "cache");
    const results = await raceClaims(cacheDir, 8);
    expect([...results].sort()).toEqual([
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
      "true",
    ]);
    expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(true);
    expect(existsSync(join(cacheDir, "tidy.stamp.claim"))).toBe(false);
  });

  it("lets exactly one of eight processes replace a stale claim", async () => {
    const cacheDir = sandbox();
    makeStale(join(cacheDir, "tidy.stamp.claim"), Date.now());
    const results = await raceClaims(cacheDir, 8);
    expect([...results].sort()).toEqual([
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
      "true",
    ]);
    expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(true);
  });

  it("replaces a stale claim and removes its own files", () => {
    const cacheDir = sandbox();
    const now = Date.now();
    makeStale(join(cacheDir, "tidy.stamp.claim"), now);

    expect(claimSweep(cacheDir, now)).toBe(true);
    expect(existsSync(join(cacheDir, "tidy.stamp.claim"))).toBe(false);
    expect(existsSync(join(cacheDir, "tidy.stamp.takeover"))).toBe(false);
  });

  it("does not replace a stale claim while another process holds the takeover mutex", () => {
    const cacheDir = sandbox();
    const now = Date.now();
    const claim = join(cacheDir, "tidy.stamp.claim");
    makeStale(claim, now);
    writeFileSync(join(cacheDir, "tidy.stamp.takeover"), "2 other-token");

    expect(claimSweep(cacheDir, now)).toBe(false);
    expect(readFileSync(claim, "utf8")).toBe("1 stale-token");
    expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(false);
  });

  it("replaces a stale takeover mutex one time", () => {
    const cacheDir = sandbox();
    const now = Date.now();
    makeStale(join(cacheDir, "tidy.stamp.claim"), now);
    makeStale(join(cacheDir, "tidy.stamp.takeover"), now);

    expect(claimSweep(cacheDir, now)).toBe(true);
    expect(existsSync(join(cacheDir, "tidy.stamp.takeover"))).toBe(false);
  });

  it("loses to a fresh claim and leaves it in place", () => {
    const cacheDir = sandbox();
    const claim = join(cacheDir, "tidy.stamp.claim");
    writeFileSync(claim, "");

    expect(claimSweep(cacheDir, Date.now())).toBe(false);
    expect(existsSync(claim)).toBe(true);
    expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(false);
  });

  /**
   * On Windows, a file that one process deletes stays "delete pending" while a
   * handle to it is open. libuv then reports EPERM when a process opens or
   * deletes that name, and EBUSY when an open handle does not share delete
   * access. Each test injects one such error where a process can meet it.
   */
  describe("claimSweep on Windows while another process deletes a claim file", () => {
    function onWindows(): void {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    }

    /**
     * Make the next `call` of `node:fs` throw an error with `code`, once: on
     * `path` itself ("exact") or on each path that starts with `path` ("prefix").
     */
    function inject(
      call: "openSync" | "readFileSync" | "unlinkSync",
      path: string,
      code: string,
      match: "exact" | "prefix" = "exact",
    ): void {
      faults.pending.push({ call, path, code, match });
    }

    /** Call claimSweep once: `true`, `false`, or `threw <code>` for an error that escapes. */
    function attempt(cacheDir: string, nowMs: number): string {
      try {
        return String(claimSweep(cacheDir, nowMs));
      } catch (cause) {
        const code =
          typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
        return `threw ${String(code)}`;
      }
    }

    it("returns false and changes no file when the create of the claim fails with EPERM", () => {
      const cacheDir = sandbox();
      const now = Date.now();
      const claim = join(cacheDir, "tidy.stamp.claim");
      const takeover = join(cacheDir, "tidy.stamp.takeover");
      makeStale(claim, now);
      // Another process holds the takeover mutex and deletes the stale claim now.
      writeFileSync(takeover, "2 other-token");
      onWindows();
      inject("openSync", claim, "EPERM");

      expect(attempt(cacheDir, now)).toBe("false");
      expect(faults.pending).toEqual([]);
      expect(readFileSync(claim, "utf8")).toBe("1 stale-token");
      expect(readFileSync(takeover, "utf8")).toBe("2 other-token");
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(false);
    });

    it("returns false when the removal of a stale takeover mutex fails with EBUSY, then claims on the next call", () => {
      const cacheDir = sandbox();
      const now = Date.now();
      const claim = join(cacheDir, "tidy.stamp.claim");
      const takeover = join(cacheDir, "tidy.stamp.takeover");
      makeStale(claim, now);
      makeStale(takeover, now);
      onWindows();
      inject("unlinkSync", takeover, "EBUSY");

      expect(attempt(cacheDir, now)).toBe("false");
      expect(faults.pending).toEqual([]);
      expect(readFileSync(claim, "utf8")).toBe("1 stale-token");
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(false);
      // The next process replaces the stale takeover mutex and the stale claim.
      expect(attempt(cacheDir, now)).toBe("true");
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(true);
      expect(existsSync(claim)).toBe(false);
      expect(existsSync(takeover)).toBe(false);
    });

    it("returns false and releases the takeover mutex when the removal of a stale claim fails with EPERM, then claims on the next call", () => {
      const cacheDir = sandbox();
      const now = Date.now();
      const claim = join(cacheDir, "tidy.stamp.claim");
      const takeover = join(cacheDir, "tidy.stamp.takeover");
      makeStale(claim, now);
      onWindows();
      inject("unlinkSync", claim, "EPERM");

      expect(attempt(cacheDir, now)).toBe("false");
      expect(faults.pending).toEqual([]);
      expect(existsSync(takeover)).toBe(false);
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(false);
      // The next process replaces the stale claim.
      expect(attempt(cacheDir, now)).toBe("true");
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(true);
      expect(existsSync(claim)).toBe(false);
    });

    it("returns true and writes the stamp when the removal of its claim at release fails with EPERM", () => {
      const cacheDir = sandbox();
      const now = Date.now();
      onWindows();
      inject("unlinkSync", join(cacheDir, "tidy.stamp.claim"), "EPERM");

      expect(attempt(cacheDir, now)).toBe("true");
      expect(faults.pending).toEqual([]);
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(true);
    });

    it("returns true and writes the stamp when the read of its claim at release fails with EPERM", () => {
      const cacheDir = sandbox();
      const now = Date.now();
      onWindows();
      inject("readFileSync", join(cacheDir, "tidy.stamp.claim"), "EPERM");

      expect(attempt(cacheDir, now)).toBe("true");
      expect(faults.pending).toEqual([]);
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(true);
    });

    it.each([
      { platform: "win32", code: "EACCES" },
      { platform: "win32", code: "EIO" },
      { platform: "linux", code: "EPERM" },
    ] as const)("throws $code from the create of the claim on $platform", ({ platform, code }) => {
      const cacheDir = sandbox();
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      inject("openSync", join(cacheDir, "tidy.stamp.claim"), code);

      expect(attempt(cacheDir, Date.now())).toBe(`threw ${code}`);
      expect(existsSync(join(cacheDir, "tidy.stamp"))).toBe(false);
    });

    /**
     * Seam (D-G): on win32, after an EPERM from the `wx` create of a claim file
     * (`openSync`), from its removal (`unlinkSync`), or from the read at release
     * (`readFileSync`), the claim code makes a probe. It creates
     * `<path>.<pid>.<16 lowercase hex>.probe` with `openSync(probe, "wx")`, then
     * removes it with `unlinkSync(probe)`. `<path>` is the path of the failed
     * call and `<pid>` is `process.pid`. When both probe calls succeed, the
     * EPERM is contention. When a probe call fails with EPERM, claimSweep throws
     * the original EPERM. EBUSY is contention and makes no probe. claimSweep
     * removes a `.probe` file of the claim or of the takeover mutex when its
     * PID has exited, and keeps it while its PID runs.
     */
    describe("probe after an EPERM", () => {
      interface Site {
        site: string;
        call: "openSync" | "readFileSync" | "unlinkSync";
        /** Makes the files that the claim code finds before the fault. */
        prepare: (claim: string, nowMs: number) => void;
        /** The result of claimSweep when the EPERM is contention. */
        contention: "true" | "false";
      }

      const SITES: Array<Site> = [
        {
          site: "the create of the claim",
          call: "openSync",
          prepare: (claim) => writeFileSync(claim, ""),
          contention: "false",
        },
        {
          site: "the removal of a stale claim",
          call: "unlinkSync",
          prepare: (claim, nowMs) => makeStale(claim, nowMs),
          contention: "false",
        },
        {
          site: "the read of its claim at release",
          call: "readFileSync",
          prepare: () => {},
          contention: "true",
        },
      ];

      const PROBE_STEPS = [
        { step: "create", probeCall: "openSync" },
        { step: "removal", probeCall: "unlinkSync" },
      ] as const;

      const PROBE_TAIL = /^[0-9a-f]{16}\.probe$/;

      /** The start of each probe name of `path` in this process: `<path>.<pid>.`. */
      function probePrefix(path: string): string {
        return `${path}.${process.pid}.`;
      }

      /** The probe paths of `path` that `call` of `node:fs` received. */
      function probeCalls(call: "openSync" | "unlinkSync", path: string): Array<string> {
        const prefix = probePrefix(path);
        return faults.seen
          .filter(
            (seen) =>
              seen.call === call &&
              seen.path.startsWith(prefix) &&
              PROBE_TAIL.test(seen.path.slice(prefix.length)),
          )
          .map((seen) => seen.path);
      }

      /** The names of the `.probe` files in `cacheDir`. */
      function probeFiles(cacheDir: string): Array<string> {
        return readdirSync(cacheDir)
          .filter((name) => name.endsWith(".probe"))
          .sort();
      }

      it.each(SITES)(
        "returns $contention when $site fails with EPERM and the probe works",
        ({ call, prepare, contention }) => {
          const cacheDir = sandbox();
          const now = Date.now();
          const claim = join(cacheDir, "tidy.stamp.claim");
          prepare(claim, now);
          onWindows();
          inject(call, claim, "EPERM");

          expect(attempt(cacheDir, now)).toBe(contention);
          expect(faults.pending).toEqual([]);
          const created = probeCalls("openSync", claim);
          expect(created).toHaveLength(1);
          expect(probeCalls("unlinkSync", claim)).toEqual(created);
          expect(probeFiles(cacheDir)).toEqual([]);
        },
      );

      it.each(SITES.flatMap((site) => PROBE_STEPS.map((step) => ({ ...site, ...step }))))(
        "throws the EPERM of $site when the $step of the probe fails with EPERM",
        ({ call, prepare, probeCall }) => {
          const cacheDir = sandbox();
          const now = Date.now();
          const claim = join(cacheDir, "tidy.stamp.claim");
          prepare(claim, now);
          onWindows();
          inject(call, claim, "EPERM");
          inject(probeCall, probePrefix(claim), "EPERM", "prefix");

          expect(() => claimSweep(cacheDir, now)).toThrow(
            `EPERM: injected fault, ${call} '${claim}'`,
          );
          expect(faults.pending).toEqual([]);
        },
      );

      it("returns false and makes no probe when the create of the claim fails with EBUSY", () => {
        const cacheDir = sandbox();
        const now = Date.now();
        const claim = join(cacheDir, "tidy.stamp.claim");
        writeFileSync(claim, "");
        onWindows();
        inject("openSync", claim, "EBUSY");

        expect(attempt(cacheDir, now)).toBe("false");
        expect(faults.pending).toEqual([]);
        expect(probeCalls("openSync", claim)).toEqual([]);
        expect(probeFiles(cacheDir)).toEqual([]);
      });

      it("removes the probe files of an exited process and keeps the probe file of a live process", async () => {
        const cacheDir = sandbox();
        const exited = spawnSync(process.execPath, ["-e", ""]).pid;
        // The child runs until its stdin closes or it is killed.
        const live = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
          stdio: ["pipe", "ignore", "ignore"],
        });
        const { promise: liveExit, resolve: exitDone } = Promise.withResolvers<void>();
        live.once("exit", () => exitDone());
        try {
          expect(live.pid).toBeTypeOf("number");
          const liveProbe = `tidy.stamp.claim.${String(live.pid)}.0123456789abcdef.probe`;
          for (const name of [
            `tidy.stamp.claim.${exited}.0123456789abcdef.probe`,
            `tidy.stamp.takeover.${exited}.fedcba9876543210.probe`,
            liveProbe,
          ]) {
            writeFileSync(join(cacheDir, name), "");
          }
          onWindows();

          expect(attempt(cacheDir, Date.now())).toBe("true");
          expect(probeFiles(cacheDir)).toEqual([liveProbe]);
        } finally {
          live.kill();
          await liveExit;
        }
      });

      it("makes no probe for an exited probe file that the folder does not let it remove", () => {
        const cacheDir = sandbox();
        const exited = spawnSync(process.execPath, ["-e", ""]).pid;
        const deadProbe = join(cacheDir, `tidy.stamp.claim.${exited}.0123456789abcdef.probe`);
        writeFileSync(deadProbe, "");
        onWindows();
        // The folder denies deletes: the removal fails, and so would the removal of a probe of it.
        inject("unlinkSync", deadProbe, "EPERM");
        inject("unlinkSync", `${deadProbe}.`, "EPERM", "prefix");

        expect(attempt(cacheDir, Date.now())).toBe("true");
        expect(probeCalls("openSync", deadProbe)).toEqual([]);
        expect(probeFiles(cacheDir)).toEqual([basename(deadProbe)]);
      });
    });
  });
});

describe("subprocesses", () => {
  it("passes shell syntax to the child as one literal argument", async () => {
    const argument = "a;b $(x) | c";
    const result = await run(
      process.execPath,
      ["-e", "console.log(process.argv[process.argv.length - 1])", argument],
      { timeoutMs: 20_000 },
    );
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(argument);
  });

  it.skipIf(process.platform === "win32")("finds docks-kit only in an absolute PATH entry", () => {
    const bin = sandbox();
    const launcher = join(bin, "docks-kit");
    writeFileSync(launcher, "#!/bin/sh\n");
    chmodSync(launcher, 0o755);

    expect(resolveDocksKit({ PATH: `relative:${bin}` }, "linux")).toBe(launcher);
    expect(() => resolveDocksKit({ PATH: "relative" }, "linux")).toThrow(
      "docks-kit is not on PATH; install docks-kit and run docks-kit sync",
    );
  });

  it("resolves Windows PATH case-insensitively and parses quoted semicolon segments", () => {
    const quotedExe = "C:\\Program Files;v2\\bin\\docks-kit.exe";
    const trailingSemicolonExe = "C:\\dir;\\docks-kit.exe";
    const secondExe = "C:\\tools\\bin\\docks-kit.exe";
    faults.virtualFiles.add(quotedExe);
    faults.virtualFiles.add(secondExe);

    expect(
      resolveDocksKit(
        { PATH: "", pAtH: '"relative;dir";"C:\\Program Files;v2\\bin";C:\\tools\\bin' },
        "win32",
      ),
    ).toBe(quotedExe);

    faults.virtualFiles.delete(quotedExe);
    expect(
      resolveDocksKit({ PATH: "", path: '"C:\\Program Files;v2\\bin";C:\\tools\\bin' }, "win32"),
    ).toBe(secondExe);

    faults.virtualFiles.clear();
    faults.virtualFiles.add(trailingSemicolonExe);
    expect(resolveDocksKit({ Path: '"C:\\dir;";C:\\tools\\bin' }, "win32")).toBe(
      trailingSemicolonExe,
    );
    expect(resolveDocksKit({ Path: '"C:\\dir;"' }, "win32")).toBe(trailingSemicolonExe);
  });

  it("recovers from unmatched quotes in Windows PATH without hiding subsequent balanced quoted entries", () => {
    const combined = '"C:\\bad;C:\\good;"C:\\Program Files;v2\\bin";C:\\tail';
    for (const expected of [
      "C:\\bad\\docks-kit.exe",
      "C:\\good\\docks-kit.exe",
      "C:\\Program Files;v2\\bin\\docks-kit.exe",
      "C:\\tail\\docks-kit.exe",
    ]) {
      faults.virtualFiles.clear();
      faults.virtualFiles.add(expected);
      expect(resolveDocksKit({ Path: combined }, "win32"), expected).toBe(expected);
    }

    for (const [searchPath, expected] of [
      ['"C:\\bad;C:\\good', "C:\\good\\docks-kit.exe"],
      ['C:\\first;"C:\\mid;C:\\end', "C:\\mid\\docks-kit.exe"],
      ['C:\\first;"C:\\mid;C:\\end', "C:\\end\\docks-kit.exe"],
      ['C:\\first;"C:\\end', "C:\\end\\docks-kit.exe"],
      ['C:\\first;C:\\end"', "C:\\end\\docks-kit.exe"],
    ] as const) {
      faults.virtualFiles.clear();
      faults.virtualFiles.add(expected);
      expect(resolveDocksKit({ Path: searchPath }, "win32"), `${searchPath} -> ${expected}`).toBe(
        expected,
      );
    }
  });
});

describe("extension handlers", () => {
  type Handler = HarnessHandler<unknown>;

  /** Loads the extension by its path into a fake omp API that keeps the handlers and the tool names. */
  function load(): Promise<Registrations<unknown>> {
    return extensionRegistrations<unknown>(join(EXTENSIONS_DIR, "hygiene.ts"));
  }

  let callCount = 0;

  function additionalContext(result: unknown): string | undefined {
    if (result === undefined) return undefined;
    if (
      typeof result === "object" &&
      result !== null &&
      !Array.isArray(result) &&
      "additionalContext" in result
    ) {
      const text = result.additionalContext;
      if (typeof text === "string") return text;
    }
    throw new Error("Expected a handler result with additionalContext text");
  }

  /**
   * Sends tool_call and tool_result for one bash call, the same as omp does.
   * `cwd` is the session folder (`ctx.cwd`), `/w` when it is not given.
   * `execute` runs between the two events in place of the command.
   */
  async function bash(
    handlers: ReadonlyMap<string, Handler>,
    command: string,
    output = "",
    call: { cwd?: string; execute?: () => void } = {},
  ): Promise<string | undefined> {
    callCount++;
    const event = { toolName: "bash", toolCallId: `call-${callCount}`, input: { command } };
    const ctx = { cwd: call.cwd ?? "/w" };
    expect(await handlers.get("tool_call")?.(event, ctx)).toBeUndefined();
    call.execute?.();
    return additionalContext(
      await handlers.get("tool_result")?.(
        { ...event, content: [{ type: "text", text: output }], isError: false },
        ctx,
      ),
    );
  }

  it("registers the three tools and the six handlers", async () => {
    const { handlers, tools } = await load();
    expect(tools).toEqual(["scratch_new", "scratch_remove", "tidy_report"]);
    expect([...handlers.keys()]).toEqual([
      "tool_call",
      "tool_result",
      "tool_execution_end",
      "session_stop",
      "session_start",
      "before_agent_start",
    ]);
  });

  it("hardens ask approval validation and expires approvals on intervening tool calls", async () => {
    const { handlers } = await load();
    const toolCall = handlers.get("tool_call");
    const toolResult = handlers.get("tool_result");
    const restoreCmd = "git restore .";
    const restoreHtml =
      '<form><fieldset><legend>Run git restore .?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label><label><input type="radio" name="confirm" value="no"> No</label></fieldset></form>';
    const unrelatedHtml =
      '<form><fieldset><legend>Use dark mode?</legend><label><input type="radio" name="theme" value="yes"> Yes</label></fieldset></form>';

    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r0", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-no", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-no",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "No" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "No"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-empty", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-empty",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [] },
        content: [{ type: "text", text: "Error: no answers." }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r2", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-timeout", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-timeout",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }],
          timedOut: true,
        },
        content: [{ type: "text", text: "No answer before the timeout" }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r3", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-dark", input: { html: unrelatedHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-dark",
        isError: false,
        input: { html: unrelatedHtml },
        details: { answers: [{ name: "theme", question: "Use dark mode?", answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "theme": "yes"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r4", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-stale", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-stale",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-status", input: { command: "git status" } },
        { cwd: "/w" },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r5", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-ok", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-ok",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r6", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-r7", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    const sshHardCmd = "ssh prod 'git restore .; docker system prune'";
    const sshHardHtml = `<form><fieldset><legend>Run ${sshHardCmd}?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-ssh-1", input: { command: sshHardCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });
    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-ssh", input: { html: sshHardHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-ssh",
        isError: false,
        input: { html: sshHardHtml },
        details: {
          answers: [{ name: "confirm", question: `Run ${sshHardCmd}?`, answer: "Yes" }],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-ssh-2", input: { command: sshHardCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    const multiHtml = [
      "<form>",
      '<fieldset><legend>Run git restore .?</legend><label><input type="radio" name="confirm" value="later"> Later</label><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset>',
      '<fieldset><legend>Use dark mode?</legend><label><input type="radio" name="theme" value="yes"> Yes</label></fieldset>',
      "</form>",
    ].join("");
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-m0", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({
      block: true,
      reason: expect.stringContaining(
        "Ask through the ask tool with the question `Run <command>?`, then retry.",
      ),
    });
    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-multi", input: { html: multiHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-multi",
        isError: false,
        input: { html: multiHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Later" },
            { name: "theme", question: "Use dark mode?", answer: "Yes" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "later",\n  "theme": "yes"\n}' },
        ],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-m1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    for (const [idx, answer] of [
      "dont run it",
      "Not sure",
      "I cannot approve this",
      "won't allow it",
      "Hold off, I need to run tests first",
      "Run git stash instead",
      "Discard only src/a.ts",
      "Run tests instead",
    ].entries()) {
      await toolCall?.(
        { toolName: "ask", toolCallId: `ext-ask-qual-${idx}`, input: { html: restoreHtml } },
        { cwd: "/w" },
      );
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: `ext-ask-qual-${idx}`,
          isError: false,
          input: { html: restoreHtml },
          details: { answers: [{ name: "confirm", question: "Run git restore .?", answer }] },
          content: [
            { type: "text", text: `User answers:\n${JSON.stringify({ confirm: answer })}` },
          ],
        },
        { cwd: "/w" },
      );
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-q-${idx}`, input: { command: restoreCmd } },
          { cwd: "/w" },
        ),
      ).toMatchObject({ block: true });
    }

    for (const [idx, [question, cmd]] of [
      ["Run git restore src/a.ts?", "git restore ."],
      ["Delete git branch old-feature?", "git branch -D main"],
      ["Run git restore over ssh on staging?", "ssh prod 'git restore .'"],
      ["Run gh release delete v0-draft?", "gh -R o/r release delete v1 --yes"],
      ["Run git clean -fd --dry-run?", "git clean -fd"],
      ["Run git clean -fd -- src/generated/?", "git clean -fd"],
      ["Run git clean -fd build/?", "git clean -fd"],
      ["Execute git clean -fd .", "git clean -fd"],
      ["Run git restore . --staged?", "git restore ."],
      ["Run ssh staging 'git restore .'?", "git restore ."],
      ["Run cd /tmp/x && git restore .?", "git restore ."],
      ["Run git stash drop stash@{2}?", "git stash drop"],
      ["Run git reset --hard HEAD~3?", "git reset --hard"],
      ["Run gh release delete v1 --yes -R o/sandbox?", "gh release delete v1 --yes"],
      ["Skip the blocked git restore . and move on?", "git restore ."],
      ["Use git stash instead of git restore .?", "git restore ."],
    ].entries()) {
      const mismatchHtml = `<form><fieldset><legend>${question}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-mm-pre-${idx}`, input: { command: cmd } },
          { cwd: "/w" },
        ),
      ).toMatchObject({ block: true });
      await toolCall?.(
        { toolName: "ask", toolCallId: `ext-ask-mm-${idx}`, input: { html: mismatchHtml } },
        { cwd: "/w" },
      );
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: `ext-ask-mm-${idx}`,
          isError: false,
          input: { html: mismatchHtml },
          details: { answers: [{ name: "confirm", question, answer: "Yes" }] },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        },
        { cwd: "/w" },
      );
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-mm-post-${idx}`, input: { command: cmd } },
          { cwd: "/w" },
        ),
      ).toMatchObject({ block: true });
    }

    const formContextHtml =
      '<form><p>Blocked: git restore .</p><fieldset><legend>Run git status instead?</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>';
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-ctx-0", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });
    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-ctx", input: { html: formContextHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-ctx",
        isError: false,
        input: { html: formContextHtml },
        details: {
          answers: [{ name: "confirm", question: "Run git status instead?", answer: "Yes" }],
        },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-ctx-1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-note", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-note",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [{ fieldId: "confirm", question: "Run git restore .?", answer: "Yes" }],
          notes: [{ fieldId: "confirm", option: "Yes", text: "If all tests pass." }],
        },
        content: [
          {
            type: "text",
            text: 'User answers:\n{\n  "confirm": "yes"\n}\nOption notes:\n- confirm (Yes): If all tests pass.',
          },
        ],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-note-1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    const sharedFieldsetHtml = [
      "<form><fieldset>",
      "<legend>Confirm</legend>",
      '<p>Run git restore .?</p><label><input type="radio" name="confirm" value="yes"> Yes</label>',
      '<p>Use dark mode?</p><label><input type="radio" name="theme" value="no"> No</label>',
      "</fieldset></form>",
    ].join("");
    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-shared", input: { html: sharedFieldsetHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-shared",
        isError: false,
        input: { html: sharedFieldsetHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes" },
            { name: "theme", question: "Use dark mode?", answer: "No" },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "yes",\n  "theme": "no"\n}' },
        ],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-shared-1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-shared-2", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    for (const [idx, question] of [
      "Run git restore .?",
      "Allow `git restore .`?",
      "Execute git restore .",
    ].entries()) {
      const validHtml = `<form><fieldset><legend>${question}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
      await toolCall?.(
        { toolName: "ask", toolCallId: `ext-ask-fmt-${idx}`, input: { html: validHtml } },
        { cwd: "/w" },
      );
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: `ext-ask-fmt-${idx}`,
          isError: false,
          input: { html: validHtml },
          details: { answers: [{ name: "confirm", question, answer: "Yes" }] },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        },
        { cwd: "/w" },
      );
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-fmt-1-${idx}`, input: { command: restoreCmd } },
          { cwd: "/w" },
        ),
      ).toBeUndefined();
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-fmt-2-${idx}`, input: { command: restoreCmd } },
          { cwd: "/w" },
        ),
      ).toMatchObject({ block: true });
    }

    for (const [idx, [question, cmd]] of [
      ["Execute git clean -fd .", "git clean -fd ."],
      ["Execute git clean -fd.", "git clean -fd"],
    ].entries()) {
      const cleanHtml = `<form><fieldset><legend>${question}</legend><label><input type="radio" name="confirm" value="yes"> Yes</label></fieldset></form>`;
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-dot-pre-${idx}`, input: { command: cmd } },
          { cwd: "/w" },
        ),
      ).toMatchObject({ block: true });
      await toolCall?.(
        { toolName: "ask", toolCallId: `ext-ask-dot-${idx}`, input: { html: cleanHtml } },
        { cwd: "/w" },
      );
      await toolResult?.(
        {
          toolName: "ask",
          toolCallId: `ext-ask-dot-${idx}`,
          isError: false,
          input: { html: cleanHtml },
          details: { answers: [{ name: "confirm", question, answer: "Yes" }] },
          content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
        },
        { cwd: "/w" },
      );
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-dot-1-${idx}`, input: { command: cmd } },
          { cwd: "/w" },
        ),
      ).toBeUndefined();
      expect(
        await toolCall?.(
          { toolName: "bash", toolCallId: `ext-dot-2-${idx}`, input: { command: cmd } },
          { cwd: "/w" },
        ),
      ).toMatchObject({ block: true });
    }

    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-rev-0", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });
    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-rev-yes", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-rev-yes",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "Yes" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "yes"\n}' }],
      },
      { cwd: "/w" },
    );
    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-rev-no", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-rev-no",
        isError: false,
        input: { html: restoreHtml },
        details: { answers: [{ name: "confirm", question: "Run git restore .?", answer: "No" }] },
        content: [{ type: "text", text: 'User answers:\n{\n  "confirm": "no"\n}' }],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-rev-1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });

    await toolCall?.(
      { toolName: "ask", toolCallId: "ext-ask-cmd-ok", input: { html: restoreHtml } },
      { cwd: "/w" },
    );
    await toolResult?.(
      {
        toolName: "ask",
        toolCallId: "ext-ask-cmd-ok",
        isError: false,
        input: { html: restoreHtml },
        details: {
          answers: [
            { name: "confirm", question: "Run git restore .?", answer: "Yes, run git restore ." },
          ],
        },
        content: [
          { type: "text", text: 'User answers:\n{\n  "confirm": "Yes, run git restore ."\n}' },
        ],
      },
      { cwd: "/w" },
    );
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-cmd-ok-1", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toBeUndefined();
    expect(
      await toolCall?.(
        { toolName: "bash", toolCallId: "ext-cmd-ok-2", input: { command: restoreCmd } },
        { cwd: "/w" },
      ),
    ).toMatchObject({ block: true });
  });

  describe("git stash entries", () => {
    let open: GitSandbox | undefined;
    afterEach(() => {
      open?.dispose();
      open = undefined;
    });

    /** The sandbox repository `main`, with one older stash entry of the user. */
    function repository(): GitSandbox {
      open = createGitSandbox();
      writeFileSync(join(open.main, "README"), "user draft\n");
      open.git(open.main, "stash", "push", "-q", "-m", "user draft");
      return open;
    }

    function shortStash(repo: GitSandbox): string {
      return repo.git(repo.main, "rev-parse", "--short", "refs/stash").trim();
    }

    /** Runs `git stash push -q -m agent` in `main` as a bash call of the agent. */
    function pushAgentStash(handlers: ReadonlyMap<string, Handler>, repo: GitSandbox) {
      return bash(handlers, "git stash push -q -m agent", "", {
        cwd: repo.main,
        execute: () => repo.git(repo.main, "stash", "push", "-q", "-m", "agent"),
      });
    }

    async function stopText(handlers: ReadonlyMap<string, Handler>): Promise<string> {
      const result = await handlers.get("session_stop")?.(
        { stop_hook_active: false },
        { cwd: "/w" },
      );
      return additionalContext(result) ?? "";
    }

    it("names the kept entry once at stop and never the older entry", async () => {
      const { handlers } = await load();
      const repo = repository();
      const user = shortStash(repo);
      writeFileSync(join(repo.main, "README"), "agent change\n");

      const created = await pushAgentStash(handlers, repo);
      const agent = shortStash(repo);
      const description = `the git stash entry ${agent} (On main: agent) in ${repo.main}`;
      expect(created).toContain(`The stash list got ${description} while this command ran.`);
      expect(created).not.toContain(user);

      const text = await stopText(handlers);
      const stashLines = text.split("\n").filter((line) => line.includes("git stash entry"));
      expect(stashLines).toHaveLength(1);
      expect(stashLines[0]).toContain(`- ${description}: run \`git -C `);
      expect(stashLines[0]).toContain(`and find ${agent}. Pop that entry`);
      expect(text).not.toContain(user);
      expect(text).not.toContain("Apply the stash");
    });

    it("gives no stop reminder after the agent pops its entry", async () => {
      const { handlers } = await load();
      const repo = repository();
      writeFileSync(join(repo.main, "README"), "agent change\n");

      expect(await pushAgentStash(handlers, repo)).toContain("the git stash entry");
      repo.git(repo.main, "stash", "pop", "-q");

      expect(await stopText(handlers)).not.toContain("git stash");
    });

    it("records nothing for a stash push with nothing to save", async () => {
      const { handlers } = await load();
      const repo = repository();
      const before = shortStash(repo);

      // refs/stash still names the older entry of the user after the push.
      expect(await pushAgentStash(handlers, repo)).toBeUndefined();
      expect(shortStash(repo)).toBe(before);
      expect(await stopText(handlers)).not.toContain("git stash");
    });

    it("records the entry of a failed call that still pushed a stash", async () => {
      const { handlers } = await load();
      const repo = repository();
      writeFileSync(join(repo.main, "README"), "agent change\n");
      const event = {
        toolName: "bash",
        toolCallId: "failed-call",
        input: { command: "git stash push -q -m agent && false" },
      };

      await handlers.get("tool_call")?.(event, { cwd: repo.main });
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent");
      const result = await handlers.get("tool_result")?.(
        { ...event, content: [], isError: true },
        { cwd: repo.main },
      );
      expect(additionalContext(result)).toContain(
        `the git stash entry ${shortStash(repo)} (On main: agent)`,
      );
      await stopText(handlers);
    });

    it("asks only to name the entry after its worktree is removed", async () => {
      const { handlers } = await load();
      const repo = repository();
      const linked = join(repo.base, "linked");
      repo.git(repo.main, "worktree", "add", "-q", "--detach", linked);
      writeFileSync(join(linked, "README"), "agent change\n");

      await bash(handlers, "git stash push -q -m agent", "", {
        cwd: linked,
        execute: () => repo.git(linked, "stash", "push", "-q", "-m", "agent"),
      });
      repo.git(repo.main, "worktree", "remove", linked);

      const text = await stopText(handlers);
      const line = text.split("\n").find((entry) => entry.includes("git stash entry")) ?? "";
      expect(line).toContain(`(On (no branch): agent) in ${linked}: its worktree was removed.`);
      expect(line).toContain("Run `git --git-dir=");
      expect(line).toContain("Do not pop or drop it, and name it in your final answer");
      expect(line).not.toContain("Pop that entry");
      expect(line).not.toContain("git -C");
    });

    it("drops the stash list of a call at tool_execution_end", async () => {
      const { handlers } = await load();
      const repo = repository();
      writeFileSync(join(repo.main, "README"), "agent change\n");
      const event = {
        toolName: "bash",
        toolCallId: "blocked-call",
        input: { command: "git stash push -q -m agent" },
      };

      // omp sends tool_execution_end and no tool_result for a blocked call.
      // A later tool_result with the same ID then has no list to compare.
      await handlers.get("tool_call")?.(event, { cwd: repo.main });
      await handlers.get("tool_execution_end")?.(
        { toolCallId: "blocked-call" },
        { cwd: repo.main },
      );
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent");
      const result = await handlers.get("tool_result")?.(
        { ...event, content: [], isError: false },
        { cwd: repo.main },
      );
      expect(result).toBeUndefined();
    });

    it("reads the stash list of ctx.cwd and not of a cwd field of the bash input", async () => {
      const { handlers } = await load();
      const repo = repository();
      writeFileSync(join(repo.main, "README"), "agent change\n");
      // omp 19.3 and later give the bash tool no cwd, so the command runs in ctx.cwd, which is
      // no repository here.
      const event = {
        toolName: "bash",
        toolCallId: "input-cwd-call",
        input: { command: "git stash push -q -m agent", cwd: repo.main },
      };

      await handlers.get("tool_call")?.(event, { cwd: repo.base });
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent");
      const result = await handlers.get("tool_result")?.(
        { ...event, content: [], isError: false },
        { cwd: repo.base },
      );
      expect(result).toBeUndefined();
      expect(await stopText(handlers)).not.toContain("git stash");
    });

    it.skipIf(process.platform === "win32")(
      "deduplicates stashList per gitDir in session_stop and skips commonGitDir when no stash was added",
      async () => {
        const { handlers } = await load();
        const repo = repository();
        const callsLog = join(repo.base, "git.log");
        const bin = sandbox();
        const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
        const gitShim = join(bin, "git");
        writeFileSync(
          gitShim,
          `#!/bin/sh\nprintf '%s\\n' "$*" >> '${callsLog}'\nexec '${realGit}' "$@"\n`,
        );
        chmodSync(gitShim, 0o755);
        vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);

        await pushAgentStash(handlers, repo);
        const afterNoop = readFileSync(callsLog, "utf8").trim().split("\n");
        expect(afterNoop.filter((line) => line.includes("--git-common-dir"))).toHaveLength(0);

        writeFileSync(join(repo.main, "README"), "first\n");
        await pushAgentStash(handlers, repo);
        writeFileSync(join(repo.main, "README"), "second\n");
        await pushAgentStash(handlers, repo);

        writeFileSync(callsLog, "");
        await handlers.get("tool_call")?.(
          { toolName: "bash", toolCallId: "echo-date-sub", input: { command: 'echo "$(date)"' } },
          { cwd: repo.main },
        );
        await handlers.get("tool_result")?.(
          {
            toolName: "bash",
            toolCallId: "echo-date-sub",
            input: { command: 'echo "$(date)"' },
            content: [],
            isError: false,
          },
          { cwd: repo.main },
        );
        await handlers.get("tool_call")?.(
          {
            toolName: "bash",
            toolCallId: "echo-dont-stash",
            input: { command: `echo "don't stash"` },
          },
          { cwd: repo.main },
        );
        await handlers.get("tool_result")?.(
          {
            toolName: "bash",
            toolCallId: "echo-dont-stash",
            input: { command: `echo "don't stash"` },
            content: [],
            isError: false,
          },
          { cwd: repo.main },
        );
        expect(readFileSync(callsLog, "utf8").trim()).toBe("");

        writeFileSync(callsLog, "");
        const text = await stopText(handlers);
        expect(text.split("\n").filter((line) => line.includes("git stash entry"))).toHaveLength(2);
        const stopCalls = readFileSync(callsLog, "utf8").trim().split("\n").filter(Boolean);
        expect(stopCalls.filter((line) => line.includes("stash list"))).toHaveLength(1);
      },
    );

    it("skips joining event.content when the command cannot read stdout", async () => {
      const { handlers } = await load();
      let contentRead = false;
      const content = [
        {
          type: "text",
          get text(): string {
            contentRead = true;
            return "/tmp/unused";
          },
        },
      ];
      const result = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "no-stdout-read",
          input: { command: "git worktree add ../wt" },
          content,
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(result)).toContain("worktree");
      expect(contentRead).toBe(false);

      const quotedEchoResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "no-stdout-read-quoted",
          input: { command: 'echo "hello"' },
          content,
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(quotedEchoResult).toBeUndefined();
      expect(contentRead).toBe(false);
    });

    it("reads event.content lazily only when a detector branch needs stdout", async () => {
      const { handlers } = await load();
      const scratchPath = resolve("/h/.cache/docks-kit/scratch/demo-ab12");
      const tempDirPath = resolve("/tmp/demo-dir");
      const runWithCountingContent = async (
        toolCallId: string,
        command: string,
        text: string,
      ): Promise<{ reads: number; context: string | undefined }> => {
        let reads = 0;
        const result = await handlers.get("tool_result")?.(
          {
            toolName: "bash",
            toolCallId,
            input: { command },
            content: [
              {
                type: "text",
                get text(): string {
                  reads += 1;
                  return text;
                },
              },
            ],
            isError: false,
          },
          { cwd: "/w" },
        );
        return { reads, context: additionalContext(result) };
      };

      const noReadCases: ReadonlyArray<string> = [
        'd"ocker" ps',
        'docker logs "api"',
        'echo "docker"',
        "docker run alpine",
        "mktemp -u",
        "true && docker run -d alpine",
        "DOCKER_HOST=$X docker run -d alpine",
      ];
      for (const [index, command] of noReadCases.entries()) {
        const outcome = await runWithCountingContent(
          `lazy-zero-${index}`,
          command,
          `${CONTAINER_ID}\n`,
        );
        expect(outcome.reads, command).toBe(0);
      }

      const readCases: ReadonlyArray<{ command: string; text: string; expected: string }> = [
        {
          command: 'docker r"un" -d alpine',
          text: `${CONTAINER_ID}\n`,
          expected: CONTAINER_ID.slice(0, 12),
        },
        {
          command: `# don't forget\ndocker r"un" -d alpine`,
          text: `${CONTAINER_ID}\n`,
          expected: CONTAINER_ID.slice(0, 12),
        },
        {
          command: "# don't\nmktem\\p -d",
          text: `${tempDirPath}\n`,
          expected: tempDirPath,
        },
        {
          command: "docks-kit scratch 2>&1 new demo",
          text: `${scratchPath}\n`,
          expected: scratchPath,
        },
      ];
      for (const [index, entry] of readCases.entries()) {
        const outcome = await runWithCountingContent(
          `lazy-one-${index}`,
          entry.command,
          entry.text,
        );
        expect(outcome.reads, entry.command).toBe(1);
        expect(outcome.context, entry.command).toContain(entry.expected);
      }

      dockerChecks.answer = (respond) => respond("");
      await stopText(handlers);
    });

    it("snapshots stashes for quoted git stash commands and reads stdout for quoted docker run commands", async () => {
      const { handlers } = await load();
      const repo = repository();
      writeFileSync(join(repo.main, "README"), "quoted stash\n");
      const stashCallId = "quoted-stash";
      const stashCommand = "git st'ash' push -m 'agent quoted' && true";
      await handlers.get("tool_call")?.(
        { toolName: "bash", toolCallId: stashCallId, input: { command: stashCommand } },
        { cwd: repo.main },
      );
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent quoted");
      const stashResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: stashCallId,
          input: { command: stashCommand },
          content: [],
          isError: false,
        },
        { cwd: repo.main },
      );
      expect(additionalContext(stashResult)).toContain("git stash entry");

      const dockerResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "quoted-docker",
          input: { command: "docker r'un' -d alpine" },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(dockerResult)).toContain(CONTAINER_ID.slice(0, 12));

      const flyExeResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "fly-exe",
          input: { command: "fly.exe deploy && echo ok" },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(flyExeResult)).toContain("remote resource");

      const quotedNameDockerResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "quoted-name-docker",
          input: { command: "d'ocker' run -d alpine 2>&1" },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(quotedNameDockerResult)).toContain(CONTAINER_ID.slice(0, 12));

      const escapedDockerResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "escaped-docker",
          input: { command: "d\\ocker run -d alpine && true" },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(escapedDockerResult)).toContain("detached container");

      const quotedGlobalDockerResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "quoted-global-docker",
          input: { command: "d'ocker' run -d --name=global alpine 2>&1" },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(quotedGlobalDockerResult)).toContain(CONTAINER_ID.slice(0, 12));

      writeFileSync(join(repo.main, "README"), "quoted git stash global\n");
      const quotedGitStashCallId = "quoted-git-stash-global";
      const quotedGitStashCommand = "gi't' st'ash' push && echo global";
      await handlers.get("tool_call")?.(
        {
          toolName: "bash",
          toolCallId: quotedGitStashCallId,
          input: { command: quotedGitStashCommand },
        },
        { cwd: repo.main },
      );
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent quoted global");
      const quotedGitStashResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: quotedGitStashCallId,
          input: { command: quotedGitStashCommand },
          content: [],
          isError: false,
        },
        { cwd: repo.main },
      );
      expect(additionalContext(quotedGitStashResult)).toContain("git stash entry");

      writeFileSync(join(repo.main, "README"), "substituted quoted git stash\n");
      const subStashCallId = "sub-quoted-git-stash";
      const subStashCommand = `"$(gi't' st'ash' push)"`;
      await handlers.get("tool_call")?.(
        {
          toolName: "bash",
          toolCallId: subStashCallId,
          input: { command: subStashCommand },
        },
        { cwd: repo.main },
      );
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent sub quoted");
      const subStashResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: subStashCallId,
          input: { command: subStashCommand },
          content: [],
          isError: false,
        },
        { cwd: repo.main },
      );
      expect(additionalContext(subStashResult)).toContain("git stash entry");

      const subDockerResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "sub-quoted-docker",
          input: { command: `"$(d'ocker' run -d alpine)"` },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(subDockerResult)).toContain("detached container");

      const commentQuotedDockerNameResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "comment-quoted-docker-name",
          input: { command: `# don't forget\nd"ocker" run -d alpine 2>&1` },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(commentQuotedDockerNameResult)).toContain(CONTAINER_ID.slice(0, 12));

      const commentQuotedDockerRunResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "comment-quoted-docker-run",
          input: { command: `# don't forget\ndocker r"un" -d alpine` },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(commentQuotedDockerRunResult)).toContain(CONTAINER_ID.slice(0, 12));

      writeFileSync(join(repo.main, "README"), "comment quoted git stash\n");
      const commentStashCallId = "comment-quoted-git-stash";
      const commentStashCommand = `# don't forget\ngit st"ash" push && git branch`;
      await handlers.get("tool_call")?.(
        {
          toolName: "bash",
          toolCallId: commentStashCallId,
          input: { command: commentStashCommand },
        },
        { cwd: repo.main },
      );
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent comment quoted");
      const commentStashResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: commentStashCallId,
          input: { command: commentStashCommand },
          content: [],
          isError: false,
        },
        { cwd: repo.main },
      );
      expect(additionalContext(commentStashResult)).toContain("git stash entry");

      const heredocQuotedDockerResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "heredoc-quoted-docker",
          input: { command: `cat <<EOF\ndon't\nEOF\nd"ocker" run -d alpine 2>&1` },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(heredocQuotedDockerResult)).toContain("detached container");

      dockerChecks.answer = (respond) => respond("");
      await stopText(handlers);
    });

    it("detects resources when redirections or quoted backslash paths appear in bash commands", async () => {
      const { handlers } = await load();
      const scratchPath = resolve("/h/.cache/docks-kit/scratch/demo-ab12");

      const worktreeResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "worktree-redirect",
          input: { command: "git worktree 2>&1 add --detach ../wt HEAD" },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(worktreeResult)).toContain("worktree");
      expect(additionalContext(worktreeResult)).toContain(resolve("/w", "../wt"));

      const quotedWorktreeResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "worktree-redirect-quoted",
          input: { command: "git worktree 2>&1 'add' --detach ../wt HEAD" },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(quotedWorktreeResult)).toContain("worktree");
      expect(additionalContext(quotedWorktreeResult)).toContain(resolve("/w", "../wt"));

      const scratchResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "scratch-redirect",
          input: { command: "docks-kit scratch 2>&1 new demo" },
          content: [{ type: "text", text: `${scratchPath}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(scratchResult)).toContain(scratchPath);

      const branchResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "pscale-redirect",
          input: { command: "pscale branch 2>&1 create db br" },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(branchResult)).toContain("remote resource");

      const atResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "quoted-backslash-at",
          input: { command: '"C:\\bin\\a"t now && true' },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(atResult)).toContain("scheduled job or service");

      const escapedAtResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "quoted-backslash-escaped-at",
          input: { command: '"C:\\bin\\a"\\t now && true' },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(escapedAtResult)).toContain("scheduled job or service");

      const escapedAtStderrResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "quoted-backslash-escaped-at-stderr",
          input: { command: '"C:\\bin\\a"\\t now 2>&1' },
          content: [],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(escapedAtStderrResult)).toContain("scheduled job or service");

      const dockerRedirectResult = await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "docker-redirect-run",
          input: { command: "docker 2>&1 run -d alpine" },
          content: [{ type: "text", text: `${CONTAINER_ID}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );
      expect(additionalContext(dockerRedirectResult)).toContain(CONTAINER_ID.slice(0, 12));

      dockerChecks.answer = (respond) => respond("");
      await stopText(handlers);
    });

    it("evicts oldest stashSnapshots entries at the exact 256 cap and refreshes re-inserted keys", async () => {
      const { handlers } = await load();
      const repo = repository();
      const command = "git stash push -q -m agent";
      for (const toolCallId of ["cap-0", "cap-1", "cap-2"]) {
        await handlers.get("tool_call")?.(
          { toolName: "bash", toolCallId, input: { command } },
          { cwd: repo.main },
        );
      }

      const emptyBin = sandbox();
      vi.stubEnv("PATH", emptyBin);
      try {
        for (let index = 3; index < 256; index += 1) {
          await handlers.get("tool_call")?.(
            { toolName: "bash", toolCallId: `cap-${index}`, input: { command } },
            { cwd: repo.main },
          );
        }
      } finally {
        vi.unstubAllEnvs();
      }

      for (const toolCallId of ["cap-0", "cap-256"]) {
        await handlers.get("tool_call")?.(
          { toolName: "bash", toolCallId, input: { command } },
          { cwd: repo.main },
        );
      }

      writeFileSync(join(repo.main, "README"), "cap test\n");
      repo.git(repo.main, "stash", "push", "-q", "-m", "agent");

      const evicted = await handlers.get("tool_result")?.(
        { toolName: "bash", toolCallId: "cap-1", input: { command }, content: [], isError: false },
        { cwd: repo.main },
      );
      expect(evicted).toBeUndefined();

      for (const toolCallId of ["cap-2", "cap-0", "cap-256"]) {
        const kept = await handlers.get("tool_result")?.(
          {
            toolName: "bash",
            toolCallId,
            input: { command },
            content: [],
            isError: false,
          },
          { cwd: repo.main },
        );
        expect(additionalContext(kept)).toContain("git stash entry");
      }

      await stopText(handlers);
    });

    it("reclaims all four stale path kinds at the 1,024 cap while live path and container entries survive", async () => {
      const { handlers } = await load();
      dockerChecks.answer = (respond) => respond("");
      await stopText(handlers);

      const dir = sandbox();
      const liveContainerId = "4d".repeat(32);
      const liveContainerShort = liveContainerId.slice(0, 12);
      const liveFile = join(dir, "live-0001");
      const staleWorktree = join(dir, "stale-worktree");
      const staleScratch = join(dir, "stale-scratch");
      const staleTempDir = join(dir, "stale-temp-dir");
      const staleTempFile = join(dir, "stale-temp-file");
      const fillerFor = (index: number) => join(dir, `filler-${String(index).padStart(4, "0")}`);
      writeFileSync(liveFile, "");

      await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "ledger-reclaim-container",
          input: { command: "docker run -d --rm img" },
          content: [{ type: "text", text: `${liveContainerId}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );

      await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "ledger-reclaim-live-file",
          input: { command: "mktemp" },
          content: [{ type: "text", text: `${liveFile}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );

      await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "ledger-reclaim-stale-worktree",
          input: { command: "git worktree add stale-worktree" },
          content: [],
          isError: false,
        },
        { cwd: dir },
      );

      await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "ledger-reclaim-stale-scratch",
          input: { command: "docks-kit scratch new stale" },
          content: [{ type: "text", text: `${staleScratch}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );

      await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "ledger-reclaim-stale-tempdir",
          input: { command: "mktemp -d" },
          content: [{ type: "text", text: `${staleTempDir}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );

      await handlers.get("tool_result")?.(
        {
          toolName: "bash",
          toolCallId: "ledger-reclaim-stale-tempfile",
          input: { command: "mktemp" },
          content: [{ type: "text", text: `${staleTempFile}\n` }],
          isError: false,
        },
        { cwd: "/w" },
      );

      for (let index = 1; index <= 1022; index += 1) {
        const path = fillerFor(index);
        writeFileSync(path, "");
        await handlers.get("tool_result")?.(
          {
            toolName: "bash",
            toolCallId: `ledger-reclaim-filler-${index}`,
            input: { command: "mktemp" },
            content: [{ type: "text", text: `${path}\n` }],
            isError: false,
          },
          { cwd: "/w" },
        );
      }

      mkdirSync(staleWorktree, { recursive: true });
      mkdirSync(staleScratch, { recursive: true });
      mkdirSync(staleTempDir, { recursive: true });
      writeFileSync(staleTempFile, "");

      dockerChecks.answer = (respond) => respond("present\n");
      const stop = await stopText(handlers);
      expect(stop).toContain(liveContainerShort);
      expect(stop).toContain(liveFile);
      expect(stop).toContain(fillerFor(1));
      expect(stop).toContain(fillerFor(1022));
      expect(stop).not.toContain(staleWorktree);
      expect(stop).not.toContain(staleScratch);
      expect(stop).not.toContain(staleTempDir);
      expect(stop).not.toContain(staleTempFile);
    });

    it("bounds live pendingLedger entries at 1,024 FIFO when all entries still exist", async () => {
      const { handlers } = await load();
      dockerChecks.answer = (respond) => respond("");
      await stopText(handlers);

      const dir = sandbox();
      const fileFor = (index: number) => join(dir, `tmp-${String(index).padStart(4, "0")}`);
      for (let index = 1; index <= 1025; index += 1) {
        writeFileSync(fileFor(index), "");
        await handlers.get("tool_result")?.(
          {
            toolName: "bash",
            toolCallId: `ledger-live-${index}`,
            input: { command: "mktemp" },
            content: [{ type: "text", text: `${fileFor(index)}\n` }],
            isError: false,
          },
          { cwd: "/w" },
        );
      }

      const stop = await stopText(handlers);
      expect(stop).not.toContain(fileFor(1));
      for (let index = 2; index <= 1025; index += 1) {
        expect(stop).toContain(fileFor(index));
      }
    });
  });

  it.skipIf(process.platform === "win32")(
    "picks up higher-priority docks-kit installs immediately and reflects in-place npmInstallVersion changes",
    async () => {
      const firstBin = sandbox();
      const secondBin = sandbox();
      const firstLauncher = join(firstBin, "docks-kit");
      const secondLauncher = join(secondBin, "docks-kit");
      writeFileSync(secondLauncher, "#!/bin/sh\necho second\n");
      chmodSync(secondLauncher, 0o755);
      vi.stubEnv("PATH", `${firstBin}:${secondBin}`);
      expect(resolveDocksKit()).toBe(secondLauncher);
      expect(await runDocksKit(["--version"], undefined, 5_000)).toBe("second\n");
      writeFileSync(firstLauncher, "#!/bin/sh\necho first\n");
      chmodSync(firstLauncher, 0o755);
      expect(resolveDocksKit()).toBe(firstLauncher);
      expect(await runDocksKit(["--version"], undefined, 5_000)).toBe("first\n");
      rmSync(firstLauncher);
      expect(resolveDocksKit()).toBe(secondLauncher);
      chmodSync(secondLauncher, 0o644);
      expect(() => resolveDocksKit()).toThrow(/docks-kit is not on PATH/);
      chmodSync(secondLauncher, 0o755);
      expect(resolveDocksKit()).toBe(secondLauncher);
      expect(await runDocksKit(["--version"], undefined, 5_000)).toBe("second\n");

      const pkgRoot = sandbox();
      const fakeHome = sandbox();
      expect(npmInstallVersion(pkgRoot, fakeHome)).toBeUndefined();
      writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ version: "0.43.0" }));
      expect(npmInstallVersion(pkgRoot, fakeHome)).toBe("0.43.0");
      writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ version: "0.44.0" }));
      expect(npmInstallVersion(pkgRoot, fakeHome)).toBe("0.44.0");
    },
  );

  it.each([
    ["npm i -g x", "global install"],
    ["npm i --global x", "global install"],
    ["bun add x -g", "global install"],
    ["disown -h %1", "background process"],
    ["sleep 100 & disown", "background process"],
  ])("reminds after %s", async (command, category) => {
    const { handlers } = await load();
    expect(await bash(handlers, command)).toContain(`This command created a ${category}`);
  });

  it.skipIf(process.platform === "win32")(
    "checks a Docker resource at stop on the daemon that created it",
    async () => {
      const bin = sandbox();
      const log = join(bin, "docker.log");
      const fakeDocker = join(bin, "docker");
      writeFileSync(
        fakeDocker,
        `#!/bin/sh\nprintf '%s|%s\\n' "$DOCKER_HOST" "$*" >> '${log}'\necho present\n`,
      );
      chmodSync(fakeDocker, 0o755);
      const savedPath = process.env["PATH"];
      const savedHost = process.env["DOCKER_HOST"];
      process.env["PATH"] = `${bin}:${savedPath ?? ""}`;
      delete process.env["DOCKER_HOST"];
      try {
        const { handlers } = await load();
        await bash(handlers, "docker --context dev compose -p app up -d");
        await bash(handlers, "DOCKER_HOST=ssh://u@h docker run -d --rm img", `${CONTAINER_ID}\n`);
        const stop = additionalContext(
          await handlers.get("session_stop")?.({ stop_hook_active: false }, {}),
        );

        expect(stop).toContain(
          "run `docker --context dev compose -p app --project-directory /w down`",
        );
        expect(stop).toContain(`run \`DOCKER_HOST=ssh://u@h docker stop ${SHORT_ID}\``);
        expect(readFileSync(log, "utf8").trim().split("\n").sort()).toEqual(
          [
            "|--context dev ps -q --filter label=com.docker.compose.project.working_dir=/w",
            `ssh://u@h|ps -aq --filter id=${SHORT_ID}`,
          ].sort(),
        );
      } finally {
        process.env["PATH"] = savedPath;
        if (savedHost === undefined) delete process.env["DOCKER_HOST"];
        else process.env["DOCKER_HOST"] = savedHost;
      }
    },
  );

  it("reminds at creation and again at stop while the directory exists", async () => {
    const { handlers } = await load();
    const directory = join(sandbox(), "scratch", "eval-ab12");
    mkdirSync(directory, { recursive: true });

    expect(await bash(handlers, "docks-kit scratch new eval", `${directory}\n`)).toBe(
      creationReminder({ kind: "scratch", path: directory }),
    );

    // An active stop hook gets no continuation while the directory is pending.
    const stop = handlers.get("session_stop");
    expect(await stop?.({ stop_hook_active: true }, { cwd: "/w" })).toBeUndefined();
    expect(await stop?.({ stop_hook_active: false }, { cwd: "/w" })).toEqual({
      continue: true,
      additionalContext: expect.stringContaining(`the scratch directory ${directory}`),
    });
    expect(await stop?.({ stop_hook_active: false }, { cwd: "/w" })).toBeUndefined();
    expect(statSync(directory).isDirectory()).toBe(true);
  });

  it("reminds at stop while a mktemp file exists", async () => {
    const { handlers } = await load();
    const file = join(sandbox(), "tmp.Y");
    writeFileSync(file, "");

    await bash(handlers, "mktemp", `${file}\n`);

    const stop = handlers.get("session_stop");
    const result = await stop?.({ stop_hook_active: false }, { cwd: "/w" });
    expect(additionalContext(result)).toContain(`the temporary file ${file}`);
  });

  describe("overlapping stops", () => {
    function stopHandler(handlers: ReadonlyMap<string, Handler>): Handler {
      const stop = handlers.get("session_stop");
      if (stop === undefined) throw new Error("the extension registered no session_stop handler");
      return stop;
    }

    /** Ends the stop check of each earlier record in this file, so a test sees only its own. */
    async function settleRecords(stop: Handler): Promise<void> {
      dockerChecks.answer = (reply) => reply("");
      await stop({ stop_hook_active: false }, {});
    }

    type HeldChecks = { count: () => number; answer: (index: number, stdout: string) => void };

    /** Holds each docker check of the extension until the test answers it by its order. */
    function holdDockerChecks(): HeldChecks {
      const held: Array<(stdout: string) => void> = [];
      dockerChecks.answer = (reply) => {
        held.push(reply);
      };
      return {
        count: () => held.length,
        answer: (index, stdout) => {
          const reply = held[index];
          if (reply === undefined) throw new Error(`docker check ${index} did not start`);
          reply(stdout);
        },
      };
    }

    /** The record of `docker run -d --rm img` in /w that printed `id`. */
    function runContainer(id: string): HygieneResource {
      const short = id.slice(0, 12);
      return { kind: "container", id: short, down: `docker stop ${short}`, docker: DEFAULT_DAEMON };
    }

    it("reminds once when two overlapping stops check the same records", async () => {
      const { handlers } = await load();
      const stop = stopHandler(handlers);
      await settleRecords(stop);
      const directory = join(sandbox(), "scratch", "late-ab12");
      const scratch: HygieneResource = { kind: "scratch", path: directory };
      const containerId = "1a".repeat(32);
      await bash(handlers, "docks-kit scratch new late", `${directory}\n`);
      await bash(handlers, "docker run -d --rm img", `${containerId}\n`);
      const checks = holdDockerChecks();

      // The first stop finds the directory missing, then waits for its
      // container check; the second stop finds both and ends first.
      const late = stop({ stop_hook_active: false }, {});
      mkdirSync(directory, { recursive: true });
      const early = stop({ stop_hook_active: false }, {});
      expect(checks.count()).toBe(2);
      checks.answer(1, "present\n");
      expect(await early).toEqual({
        continue: true,
        additionalContext: stopReminder([scratch, runContainer(containerId)], []),
      });
      // Neither the stale missing directory nor the second present container
      // changes the reminded keys or repeats the reminder.
      checks.answer(0, "present\n");
      expect(await late).toBeUndefined();

      // A repeated creation gets its notice, and the key stays reminded.
      expect(await bash(handlers, "docks-kit scratch new late", `${directory}\n`)).toBe(
        creationReminder(scratch),
      );
      expect(await stop({ stop_hook_active: false }, {})).toBeUndefined();
      expect(checks.count()).toBe(2);
    });

    it("keeps a record stored again while a stop found the old one missing", async () => {
      const { handlers } = await load();
      const stop = stopHandler(handlers);
      await settleRecords(stop);
      const directory = join(sandbox(), "scratch", "again-ab12");
      const scratch: HygieneResource = { kind: "scratch", path: directory };
      const containerId = "2b".repeat(32);
      await bash(handlers, "docks-kit scratch new again", `${directory}\n`);
      await bash(handlers, "docker run -d --rm img", `${containerId}\n`);
      const checks = holdDockerChecks();

      // The stop finds the directory missing and waits for its container
      // check, while a call creates the directory and records it again.
      const checking = stop({ stop_hook_active: false }, {});
      mkdirSync(directory, { recursive: true });
      expect(await bash(handlers, "docks-kit scratch new again", `${directory}\n`)).toBe(
        creationReminder(scratch),
      );
      expect(checks.count()).toBe(1);
      checks.answer(0, "");
      expect(await checking).toBeUndefined();

      // The missing container leaves the ledger, and the next stop checks the
      // new directory record.
      expect(await stop({ stop_hook_active: false }, {})).toEqual({
        continue: true,
        additionalContext: stopReminder([scratch], []),
      });
      expect(checks.count()).toBe(1);
    });

    it("checks a record stored again while a stop found the old one present", async () => {
      const { handlers } = await load();
      const stop = stopHandler(handlers);
      await settleRecords(stop);
      const containerId = "3c".repeat(32);
      const container = runContainer(containerId);
      await bash(handlers, "docker run -d --rm img", `${containerId}\n`);
      const checks = holdDockerChecks();

      // A call records the container again while the stop checks the old record.
      const checking = stop({ stop_hook_active: false }, {});
      expect(await bash(handlers, "docker run -d --rm img", `${containerId}\n`)).toBe(
        creationReminder(container),
      );
      expect(checks.count()).toBe(1);
      checks.answer(0, "present\n");
      expect(await checking).toBeUndefined();

      // The old result neither reminded nor marked the new record.
      const next = stop({ stop_hook_active: false }, {});
      expect(checks.count()).toBe(2);
      checks.answer(1, "present\n");
      expect(await next).toEqual({
        continue: true,
        additionalContext: stopReminder([container], []),
      });
    });
  });

  it("ignores a failed bash call", async () => {
    const { handlers } = await load();
    const result = await handlers.get("tool_result")?.(
      { toolName: "bash", input: { command: "git stash" }, content: [], isError: true },
      { cwd: "/w" },
    );
    expect(result).toBeUndefined();
  });

  /**
   * Seam (D-G): the session_start handler keeps the message of an error that
   * stops the sweep. The next tool_result of the main session (`ctx.agent`
   * absent or `kind: "main"`) adds the line
   * `docks-kit sweep did not start: <message>` to its additionalContext, one
   * time. A tool_result of a subagent does not show or use the line.
   */
  it("shows a sweep error once, on the next tool result of the main session", async () => {
    const home = sandbox();
    const bin = sandbox();
    // resolveDocksKit only checks the file; the sweep stops before it starts docks-kit.
    const launcher = join(bin, process.platform === "win32" ? "docks-kit.exe" : "docks-kit");
    writeFileSync(launcher, "#!/bin/sh\n");
    chmodSync(launcher, 0o755);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PATH", bin);
    const claim = join(home, ".cache", "docks-kit", "tidy.stamp.claim");
    faults.pending.push({ call: "openSync", path: claim, code: "EACCES", match: "exact" });
    const { handlers } = await load();

    expect(await handlers.get("session_start")?.({}, { cwd: "/w" })).toBeUndefined();
    expect(faults.pending).toEqual([]);
    const subagentResult = await handlers.get("tool_result")?.(
      { toolName: "bash", input: { command: "ls" }, content: [], isError: false },
      { cwd: "/w", agent: { kind: "sub" } },
    );
    expect(subagentResult).toBeUndefined();
    expect(await bash(handlers, "ls")).toBe(
      `docks-kit sweep did not start: EACCES: injected fault, openSync '${claim}'`,
    );
    expect(await bash(handlers, "ls")).toBeUndefined();
  });

  it("shows no sweep error and makes no claim when docks-kit is not on PATH", async () => {
    const home = sandbox();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    // A checkout user who runs ./docks-kit has no launcher on PATH.
    vi.stubEnv("PATH", sandbox());
    const { handlers } = await load();

    expect(await handlers.get("session_start")?.({}, { cwd: "/w" })).toBeUndefined();
    expect(await bash(handlers, "ls")).toBeUndefined();
    expect(existsSync(join(home, ".cache", "docks-kit", "tidy.stamp.claim"))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("CLI version check of the plugin install", () => {
  const PLUGIN_VERSION = "1.3.0";
  const PROMPT_EVENT = {
    type: "before_agent_start",
    reason: "prompt",
    prompt: "hi",
    systemPrompt: [],
  };

  interface Tool {
    readonly name: string;
    readonly execute: (id: string, params: object, signal?: AbortSignal) => Promise<unknown>;
  }

  interface Loaded {
    readonly handlers: ReadonlyMap<string, (event: object, ctx: object) => Promise<unknown>>;
    readonly tools: ReadonlyMap<string, Tool>;
  }

  function pluginCopy(root: string, version: string): string {
    mkdirSync(join(root, "extensions"), { recursive: true });
    for (const file of [
      "hygiene.ts",
      "hygiene-core.ts",
      "hygiene-guards-core.ts",
      "hygiene-shell-core.ts",
      "hygiene-sweep-core.ts",
      "docks-kit-cli-core.ts",
    ]) {
      writeFileSync(join(root, "extensions", file), readFileSync(join(EXTENSIONS_DIR, file)));
    }
    writeFileSync(
      join(root, "package.json"),
      `${JSON.stringify({ name: "docks-kit-omp", version, type: "module" })}\n`,
    );
    return join(root, "extensions", "hygiene.ts");
  }

  async function loadFrom(file: string): Promise<Loaded> {
    const extension: { readonly default?: unknown } = await import(file);
    const factory = extension.default;
    if (typeof factory !== "function") throw new Error(`${file} has no default factory`);
    const handlers = new Map<string, (event: object, ctx: object) => Promise<unknown>>();
    const tools = new Map<string, Tool>();
    const schema: object = { describe: () => schema, array: () => schema };
    Reflect.apply(factory, undefined, [
      {
        on: (name: string, handler: (event: object, ctx: object) => Promise<unknown>) =>
          handlers.set(name, handler),
        registerTool: (tool: Tool) => tools.set(tool.name, tool),
        arktype: Object.assign(() => schema, { string: schema }),
      },
    ]);
    return { handlers, tools };
  }

  function homeWithFreshSweep(): string {
    const home = sandbox();
    mkdirSync(join(home, ".cache", "docks-kit"), { recursive: true });
    writeFileSync(join(home, ".cache", "docks-kit", "tidy.stamp"), "");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    return home;
  }

  function cliOnPath(version: string | undefined): void {
    const bin = sandbox();
    if (version !== undefined) {
      const launcher = join(bin, "docks-kit");
      writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
      chmodSync(launcher, 0o755);
    }
    vi.stubEnv("PATH", bin);
  }

  async function noticeAtStart(loaded: Loaded, ctx: object = { cwd: "/w" }): Promise<unknown> {
    await loaded.handlers.get("session_start")?.({}, ctx);
    return loaded.handlers.get("before_agent_start")?.(PROMPT_EVENT, ctx);
  }

  async function versionNotice(loaded: Loaded, first?: unknown): Promise<string> {
    let notice = first;
    for (let attempt = 0; attempt < 20 && notice === undefined; attempt++) {
      notice = await loaded.handlers.get("before_agent_start")?.(PROMPT_EVENT, { cwd: "/w" });
    }
    if (notice && typeof notice === "object" && "message" in notice) {
      const { message } = notice;
      if (
        message &&
        typeof message === "object" &&
        "content" in message &&
        typeof message.content === "string"
      ) {
        return message.content;
      }
    }
    throw new Error("No CLI version notice on the main session's prompts");
  }

  function npmInstall(): string {
    return pluginCopy(join(sandbox(), "plugins", "node_modules", "docks-kit-omp"), PLUGIN_VERSION);
  }

  it.each([
    ["older", "1.2.9", `bun add -g docks-kit@${PLUGIN_VERSION}`],
    ["newer", "1.10.0", "omp plugin upgrade docks-kit-omp"],
    ["newer by a major version", "2.0.0", "omp plugin upgrade docks-kit-omp"],
    ["missing", undefined, `bun add -g docks-kit@${PLUGIN_VERSION}`],
  ])(
    "tells the main session of an npm install how to fix a CLI that is %s",
    async (_state, cliVersion, command) => {
      homeWithFreshSweep();
      cliOnPath(cliVersion);
      const loaded = await loadFrom(npmInstall());

      const content = await versionNotice(loaded, await noticeAtStart(loaded));
      expect(content).toContain(command);
      expect(content).not.toContain("docks-kit sync");
      expect(
        await loaded.handlers.get("before_agent_start")?.(PROMPT_EVENT, { cwd: "/w" }),
      ).toBeUndefined();
    },
  );

  it("adds nothing when the CLI of an npm install has the plugin version", async () => {
    homeWithFreshSweep();
    cliOnPath(PLUGIN_VERSION);
    expect(await noticeAtStart(await loadFrom(npmInstall()))).toBeUndefined();
  });

  it("does not hold the first prompt while the CLI version check of an npm install runs", async () => {
    homeWithFreshSweep();
    const bin = sandbox();
    const answer = join(bin, "answer");
    const launcher = join(bin, "docks-kit");
    writeFileSync(
      launcher,
      `#!/bin/sh\nwhile [ -d '${bin}' ] && [ ! -e '${answer}' ]; do sleep 0.05; done\nprintf '%s\\n' '1.2.9'\n`,
    );
    chmodSync(launcher, 0o755);
    vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
    const loaded = await loadFrom(npmInstall());
    const prompt = () => loaded.handlers.get("before_agent_start")?.(PROMPT_EVENT, { cwd: "/w" });
    await loaded.handlers.get("session_start")?.({}, { cwd: "/w" });

    const held = Promise.withResolvers<string>();
    setTimeout(held.resolve, 3000, "held");
    const first = await Promise.race([prompt(), held.promise]);
    expect(first).toBeUndefined();

    writeFileSync(answer, "");
    expect(await versionNotice(loaded)).toContain(`bun add -g docks-kit@${PLUGIN_VERSION}`);
  });

  it.each(["--version", "-rf", ".hidden"])(
    "gives the label %s to the CLI as the label, and the CLI refuses it",
    async (label) => {
      homeWithFreshSweep();
      const bin = sandbox();
      const launcher = join(bin, "docks-kit");
      writeFileSync(launcher, `#!/bin/sh\nexec '${BUN_RUNTIME}' '${cliEntry()}' "$@"\n`);
      chmodSync(launcher, 0o755);
      vi.stubEnv("PATH", bin);
      const { tools } = await loadFrom(npmInstall());
      const failure = await tools
        .get("scratch_new")
        ?.execute("call-1", { label })
        .then(
          () => new Error("scratch_new did not fail"),
          (error: unknown) => error,
        );
      expect(String(failure)).toContain("label must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
    },
    SPAWN_TIMEOUT_MS,
  );

  it("adds nothing for a subagent of an npm install", async () => {
    homeWithFreshSweep();
    cliOnPath("1.2.9");
    const loaded = await loadFrom(npmInstall());
    expect(await noticeAtStart(loaded, { cwd: "/w", agent: { kind: "sub" } })).toBeUndefined();
  });

  it.each([
    [
      "the synced kit plugin folder",
      (home: string) => join(home, ".docks-kit", "omp-plugin"),
      PLUGIN_VERSION,
    ],
    ["an unreleased tree", () => join(sandbox(), "SoT", ".omp", "plugin"), "0.0.0"],
  ])("stays silent for %s with an older CLI", async (_install, root, version) => {
    const home = homeWithFreshSweep();
    cliOnPath("1.2.9");
    const loaded = await loadFrom(pluginCopy(root(home), version));
    expect(await noticeAtStart(loaded)).toBeUndefined();
  });

  it.each([
    [
      "an npm install",
      () => npmInstall(),
      `bun add -g docks-kit@${PLUGIN_VERSION}`,
      "docks-kit sync",
    ],
    [
      "the synced kit plugin folder",
      () => pluginCopy(join(process.env["HOME"] ?? "", ".docks-kit", "omp-plugin"), PLUGIN_VERSION),
      "docks-kit is not on PATH; install docks-kit and run docks-kit sync",
      "bun add -g",
    ],
  ])(
    "names the install command of %s when a tool finds no CLI on PATH",
    async (_install, install, expected, absent) => {
      homeWithFreshSweep();
      cliOnPath(undefined);
      const { tools } = await loadFrom(install());
      const failure = await tools
        .get("scratch_new")
        ?.execute("call-1", { label: "probe" })
        .then(
          () => new Error("scratch_new did not fail"),
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error)) return;
      expect(failure.message).toContain(expected);
      expect(failure.message).not.toContain(absent);
    },
  );

  it("does not let an older before_agent_start clear a newer session_start cliNotice", async () => {
    homeWithFreshSweep();
    const bin1 = sandbox();
    const gate1 = join(bin1, "gate1");
    const launcher1 = join(bin1, "docks-kit");
    writeFileSync(
      launcher1,
      `#!/bin/sh\nwhile [ -d '${bin1}' ] && [ ! -e '${gate1}' ]; do sleep 0.02; done\nprintf '%s\\n' '1.2.9'\n`,
    );
    chmodSync(launcher1, 0o755);

    const bin2 = sandbox();
    const launcher2 = join(bin2, "docks-kit");
    writeFileSync(launcher2, "#!/bin/sh\nprintf '%s\\n' '1.10.0'\n");
    chmodSync(launcher2, 0o755);

    const loaded = await loadFrom(npmInstall());
    vi.stubEnv("PATH", `${bin1}:/usr/bin:/bin`);
    await loaded.handlers.get("session_start")?.({}, { cwd: "/w" });

    const firstPrompt = loaded.handlers.get("before_agent_start")?.(PROMPT_EVENT, { cwd: "/w" });

    vi.stubEnv("PATH", `${bin2}:/usr/bin:/bin`);
    await loaded.handlers.get("session_start")?.({}, { cwd: "/w" });
    writeFileSync(gate1, "");

    const firstNotice = await versionNotice(loaded, await firstPrompt);
    expect(firstNotice).toContain(`bun add -g docks-kit@${PLUGIN_VERSION}`);

    const secondNotice = await versionNotice(loaded);
    expect(secondNotice).toContain("omp plugin upgrade docks-kit-omp");

    expect(
      await loaded.handlers.get("before_agent_start")?.(PROMPT_EVENT, { cwd: "/w" }),
    ).toBeUndefined();
  });

  it.each([
    ["0.44.0-rc.2", "0.44.0-rc.1", "bun add -g docks-kit@0.44.0-rc.2"],
    ["0.44.0-rc.2", "0.44.0-rc.10", "omp plugin upgrade docks-kit-omp"],
    ["0.44.0-rc.2", "0.44.0-rc.2", undefined],
    ["0.44.0-alpha", "0.44.0-beta", "omp plugin upgrade docks-kit-omp"],
    ["0.44.0-alpha.1", "0.44.0-alpha", "bun add -g docks-kit@0.44.0-alpha.1"],
    ["0.44.0-alpha.beta", "0.44.0-alpha.1", "bun add -g docks-kit@0.44.0-alpha.beta"],
    ["0.44.0", "0.44.0-rc.1", "bun add -g docks-kit@0.44.0"],
    ["0.44.0-rc.1", "0.44.0", "omp plugin upgrade docks-kit-omp"],
    ["1.0.0-rc.1", "1.0.0-rc.01", undefined],
    ["1.3.0", "1.0.0-rc.01", undefined],
    ["1.0.0-rc.4", "1.0.0-rc..4", undefined],
    ["1.3.0", "1.0.0-rc..4", undefined],
    ["1.0.0-rc.1", "1.0.0-rc_1", undefined],
    ["1.3.0", "1.0.0-rc_1", undefined],
  ])(
    "compares prerelease versions accurately (%s plugin vs %s CLI)",
    async (pluginVersion, cliVersion, expected) => {
      cliOnPath(cliVersion);
      const notice = await cliVersionNotice(pluginVersion);
      if (expected === undefined) expect(notice).toBeUndefined();
      else expect(notice).toContain(expected);
    },
  );

  it("returns undefined from cliVersionNotice when running the CLI rejects", async () => {
    const bin = sandbox();
    const broken = join(bin, "docks-kit");
    writeFileSync(broken, "#!/nonexistent/docks-kit-interpreter-missing\n");
    chmodSync(broken, 0o755);
    vi.stubEnv("PATH", bin);

    await expect(cliVersionNotice(PLUGIN_VERSION)).resolves.toBeUndefined();
  });
});
