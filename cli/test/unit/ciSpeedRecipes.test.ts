import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { tempDir } from "../lib/extensions/harness";

/**
 * Replays the shell recipes of the ci-speed references as users copy them: the
 * recipe text comes from the reference files, bash and the real `jq` run it, and
 * a stub `gh` answers from fixtures. `CI_SPEED_REFERENCES` points the test at
 * another copy of the references, so a mutated copy can prove the cases red.
 */
const REFERENCES =
  process.env["CI_SPEED_REFERENCES"] ??
  join(import.meta.dirname, "../../../SoT/.omp/plugin/skills/ci-speed/references");
const STUB = join(import.meta.dirname, "../lib/ghReplayStub.ts");

beforeAll(() => {
  if (process.platform === "win32") return;
  const jq = spawnSync("jq", ["--version"], { encoding: "utf8" });
  if (jq.error !== undefined || jq.status !== 0) {
    throw new Error("the ci-speed replay tests need the standalone jq command on PATH");
  }
});

type Entry = { readonly pages: ReadonlyArray<unknown> } | { readonly exit: number };
type Fixture = Readonly<Record<string, Entry>>;

interface Replay {
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: string;
}

/** The bash block number `index` (from 0) after `heading` in a reference file. */
function bashBlock(file: string, heading: string, index = 0): string {
  const text = readFileSync(join(REFERENCES, file), "utf8");
  const section = text.indexOf(`\n${heading}\n`);
  if (section < 0) throw new Error(`missing heading "${heading}" in ${file}`);
  const fence = "\n```bash\n";
  let open = text.indexOf(fence, section);
  for (let skip = index; skip > 0 && open >= 0; skip--) open = text.indexOf(fence, open + 1);
  if (open < 0) throw new Error(`missing bash block ${index} after "${heading}" in ${file}`);
  const body = open + fence.length;
  return text.slice(body, text.indexOf("\n```", body));
}

/** Steps 3b and 3c of the verifier: from `# 3b.` to the line before `# 4.`. */
function verifierSlice(): string {
  const lines = bashBlock("github-actions.md", "## Verify a gate result").split("\n");
  const from = lines.findIndex((line) => line.startsWith("# 3b."));
  const to = lines.findIndex((line) => line.startsWith("# 4."));
  if (from < 0) throw new Error('missing marker "# 3b." in github-actions.md');
  if (to < from) throw new Error('missing marker "# 4." in github-actions.md');
  return lines.slice(from, to).join("\n");
}

function measureRecipe(firstLine: string): string {
  const recipe = bashBlock("measure.md", "## Commands")
    .split(/\n[ \t]*\n/)
    .find((block) => block.startsWith(firstLine));
  if (recipe === undefined) throw new Error(`missing marker "${firstLine}" in measure.md`);
  return recipe;
}

function replay(script: string, fixture: Fixture): Replay {
  const dir = tempDir("ci-speed-replay-");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/sh\nexec "$GH_STUB_BUN" "$GH_STUB_SCRIPT" "$@"\n', {
    mode: 0o755,
  });
  const fixturePath = join(dir, "fixture.json");
  writeFileSync(fixturePath, JSON.stringify(fixture));
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const run = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
      GH_STUB_BUN: BUN_RUNTIME,
      GH_STUB_SCRIPT: STUB,
      GH_FIXTURE: fixturePath,
      GH_CALLS: calls,
    },
  });
  if (run.error) throw run.error;
  return { stdout: run.stdout, stderr: run.stderr, calls: readFileSync(calls, "utf8") };
}

const RUN = "repos/o/r/actions/runs/7";
const NO_RUNNER = {
  runner_id: 0,
  runner_name: "",
  runner_group_id: 0,
  runner_group_name: "",
  steps: [],
};
const RUNNER = {
  runner_id: 5,
  runner_name: "GitHub Actions 5",
  runner_group_id: 0,
  runner_group_name: "GitHub Actions",
};
const STARTED = [
  { name: "Set up job", started_at: "2026-12-02T10:00:05Z" },
  { name: "Run tests", started_at: "2026-12-02T10:00:10Z" },
];

const job = (id: number, name: string, conclusion: string, record: object = RUNNER) => ({
  id,
  name,
  conclusion,
  steps: STARTED,
  ...record,
});
const page = (total: number, jobs: ReadonlyArray<object>) => ({ total_count: total, jobs });

/** Two attempts with push-access actors; attempt 2 holds one passing job. */
const ACTORS: Fixture = {
  [`${RUN}/attempts/1`]: { pages: [{ triggering_actor: { login: "alice" } }] },
  [`${RUN}/attempts/2`]: { pages: [{ triggering_actor: { login: "bob" } }] },
  "repos/o/r/collaborators/alice/permission": {
    pages: [{ user: { permissions: { push: true } } }],
  },
  "repos/o/r/collaborators/bob/permission": { pages: [{ user: { permissions: { push: true } } }] },
  [`${RUN}/attempts/2/jobs?per_page=100`]: { pages: [page(1, [job(201, "lint", "success")])] },
};

function verifier(attempt: number, jobsOfAttempt1: Entry, script = verifierSlice()): Replay {
  return replay(`repo=o/r run=7 attempt=${attempt}\n${script}`, {
    ...ACTORS,
    [`${RUN}/attempts/1/jobs?per_page=100`]: jobsOfAttempt1,
  });
}

const rows = (stdout: string, prefix: string) =>
  stdout.split("\n").filter((line) => line.startsWith(prefix));

describe.skipIf(process.platform === "win32")("Verify a gate result, steps 3b and 3c", () => {
  it("reads every page of an attempt and lists each job that did not pass", () => {
    const { stdout } = verifier(2, {
      pages: [
        page(3, [job(101, "request", "success"), job(102, "lint", "failure")]),
        page(3, [job(103, "portable", "failure")]),
      ],
    });
    expect(stdout).toContain("attempt 1: 3 jobs read");
    expect(rows(stdout, "1\t").map((row) => row.split("\t").slice(1, 6).join("\t"))).toEqual([
      "102\tlint\tfailure\tGitHub Actions 5\t2",
      "103\tportable\tfailure\tGitHub Actions 5\t2",
    ]);
  });

  it("reports a partial job read as unverified", () => {
    const { stdout } = verifier(2, {
      pages: [page(3, [job(101, "request", "success"), job(102, "lint", "failure")])],
    });
    expect(stdout).toContain("attempt 1: unverified (2 of 3 jobs)");
    expect(stdout).not.toMatch(/^attempt 1: \d+ jobs read$/m);
  });

  it("reports a failed job read as unverified", () => {
    const { stdout } = verifier(2, { exit: 1 });
    expect(stdout).toContain("attempt 1: unverified (read failed)");
  });

  it("lists the failures of the latest attempt without a read of a later attempt", () => {
    const { stdout, calls } = replay(`repo=o/r run=7 attempt=2\n${verifierSlice()}`, {
      ...ACTORS,
      [`${RUN}/attempts/1/jobs?per_page=100`]: {
        pages: [page(1, [job(101, "lint", "success")])],
      },
      [`${RUN}/attempts/2/jobs?per_page=100`]: {
        pages: [page(1, [job(201, "portable", "cancelled", NO_RUNNER)])],
      },
    });
    expect(rows(stdout, "2\t201\tportable\tcancelled\t")).toHaveLength(1);
    expect(stdout).not.toContain("unverified");
    expect(calls).not.toContain("attempts/3");
  });

  it("classifies a job as eligible only when GitHub assigned no runner", () => {
    // Each variant changes one field of the observed no-runner record.
    const variants: ReadonlyArray<readonly [number, object]> = [
      [303, { runner_id: null }],
      [304, { runner_name: "GitHub Actions 7" }],
      [305, { runner_group_id: 3 }],
      [306, { runner_group_name: "GitHub Actions" }],
      [307, { steps: STARTED.slice(0, 1) }],
    ];
    const { stdout } = verifier(1, {
      pages: [
        page(8, [
          job(301, "macos", "cancelled", NO_RUNNER),
          job(302, "linux", "failure", RUNNER),
          ...variants.map(([id, change]) =>
            job(id, "lint", "failure", { ...NO_RUNNER, ...change }),
          ),
          { id: 308, name: "windows", conclusion: "failure", steps: [] },
        ]),
      ],
    });
    const classOf = (id: number) => rows(stdout, `1\t${id}\t`)[0]?.split("\t").at(-1);
    expect(classOf(301)).toBe("no-runner");
    expect(classOf(302)).toBe("got-runner");
    for (const id of [303, 304, 305, 306, 307, 308])
      expect(classOf(id), `job ${id}`).toBe("unverified");
  });

  it("reports a job read without --paginate as a failed read", () => {
    const { stdout, stderr } = verifier(
      2,
      { pages: [page(1, [job(101, "lint", "success")])] },
      verifierSlice().replaceAll("--paginate ", ""),
    );
    expect(stdout).toContain("attempt 1: unverified (read failed)");
    expect(stderr).toContain("`--paginate` required when passing `--slurp`");
  });
});

const TIMING = "# Last 10 gate runs";
const ALL_ATTEMPTS = "# Every attempt of every job";
const timed = (name: string, completed = "2026-12-02T10:01:05Z") => ({
  name,
  created_at: "2026-12-02T10:00:00Z",
  started_at: "2026-12-02T10:00:05Z",
  completed_at: completed,
});
const COMPLETE = { pages: [page(2, [timed("lint"), timed("portable")])] };

function timing(run12Jobs: Entry): Replay {
  return replay(measureRecipe(TIMING), {
    "run list": { pages: [[{ databaseId: 11 }, { databaseId: 12 }]] },
    "repos/OWNER/REPO/actions/runs/11/attempts/1": { pages: [{ conclusion: "success" }] },
    "repos/OWNER/REPO/actions/runs/12/attempts/1": { pages: [{ conclusion: "success" }] },
    "repos/OWNER/REPO/actions/runs/11/attempts/1/jobs?per_page=100": COMPLETE,
    "repos/OWNER/REPO/actions/runs/12/attempts/1/jobs?per_page=100": run12Jobs,
  });
}

const ONE_RUN_COUNTED = "sample: 1 runs (target 10); failed or partial reads: 1";

describe.skipIf(process.platform === "win32")("measure.md run recipes", () => {
  it("counts a run only after a complete read whose times all convert", () => {
    const { stdout, stderr } = timing(COMPLETE);
    expect(rows(stdout, "11\t")).toEqual(["11\tlint\t5\t60", "11\tportable\t5\t60"]);
    expect(rows(stdout, "12\t")).toEqual(["12\tlint\t5\t60", "12\tportable\t5\t60"]);
    expect(stderr).toContain("sample: 2 runs (target 10); failed or partial reads: 0");
  });

  it("counts a partial job read as a read error", () => {
    const { stdout, stderr } = timing({ pages: [page(3, [timed("lint"), timed("portable")])] });
    expect(stderr).toContain(ONE_RUN_COUNTED);
    expect(rows(stdout, "12\t")).toEqual([]);
  });

  it("counts a failed job read as a read error", () => {
    const { stdout, stderr } = timing({ exit: 1 });
    expect(stderr).toContain(ONE_RUN_COUNTED);
    expect(rows(stdout, "12\t")).toEqual([]);
  });

  it("counts a failed time conversion as a read error and prints no row of that run", () => {
    const { stdout, stderr } = timing({
      pages: [page(2, [timed("lint"), timed("portable", "not a time")])],
    });
    expect(stderr).toContain(ONE_RUN_COUNTED);
    expect(rows(stdout, "12\t")).toEqual([]);
  });

  it("reports a failed run list read apart from an empty sample", () => {
    const failedList: Fixture = { "run list": { exit: 1 } };
    const timingRun = replay(measureRecipe(TIMING), failedList);
    expect(timingRun.stderr).toContain("run list: read failed");
    expect(timingRun.stderr).not.toContain("sample:");
    expect(timingRun.stdout).toBe("");
    expect(replay(measureRecipe(ALL_ATTEMPTS), failedList).stderr).toContain(
      "run list: read failed",
    );
    const failedRun = replay(measureRecipe(ALL_ATTEMPTS), {
      "run list": { pages: [[{ databaseId: 11 }, { databaseId: 12 }]] },
      "repos/OWNER/REPO/actions/runs/11/jobs?per_page=100&filter=all": { exit: 1 },
      "repos/OWNER/REPO/actions/runs/12/jobs?per_page=100&filter=all": {
        pages: [{ jobs: [{ ...timed("lint"), conclusion: "success" }] }],
      },
    });
    expect(failedRun.stderr).toContain("run 11: read failed");
    expect(failedRun.stdout).toBe("12\tlint\tsuccess\t60\n");
  });
});

/**
 * The script of the gitlink step of the affected-only gate runs as users copy it, with git that
 * has no user or system configuration and a fixed identity, so that each case starts alike.
 */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function git(cwd: string, ...args: ReadonlyArray<string>): string {
  const run = spawnSync("git", ["-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function write(dir: string, file: string, text: string): void {
  const full = join(dir, file);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
}

interface Merge {
  readonly root: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
}

/**
 * A test merge commit as a `pull_request` run checks it out: `base` sets up the base commit of
 * `main`, `change` makes the pull request commit, and `git merge --no-ff` joins them.
 */
function merge(base: (repo: string) => void, change: (repo: string) => void): Merge {
  const root = tempDir("ci-speed-mode-scan-");
  const sub = join(root, "sub");
  mkdirSync(sub);
  git(sub, "init", "-q", "-b", "main");
  git(sub, "commit", "-q", "--allow-empty", "-m", "sub");
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  write(repo, "src/a.ts", "a\n");
  write(repo, ".gitignore", "dist/\n");
  write(repo, "src/.nxignore", "*.snap\n");
  base(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "pr");
  change(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  const baseSha = git(repo, "rev-parse", "main");
  const headSha = git(repo, "rev-parse", "pr");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", "merge", "pr");
  return { root, repo, base: baseSha, head: headSha };
}

function scan({ root, base, head }: Merge, cwd: string): number | null {
  const run = spawnSync("bash", ["-c", bashBlock("affected-and-hooks.md", "### Mode scan")], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, BASE_SHA: base, HEAD_SHA: head, TMPDIR: root },
  });
  if (run.error) throw run.error;
  return run.status;
}

const AFFECTED = 0;
const noBase = () => undefined;
const addSubmodule = (repo: string) => git(repo, "submodule", "add", "-q", "../sub", "vendor/sub");

describe.skipIf(process.platform === "win32")("affected-and-hooks.md mode scan", () => {
  it("takes the affected branch for a clean source diff", () => {
    const pr = merge(noBase, (repo) => write(repo, "src/a.ts", "b\n"));
    expect(scan(pr, pr.repo)).toBe(AFFECTED);
  });

  it("runs every target when the pull request adds a gitlink", () => {
    const pr = merge(noBase, addSubmodule);
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("runs every target when the pull request removes a gitlink", () => {
    const pr = merge(addSubmodule, (repo) => git(repo, "rm", "-q", "vendor/sub"));
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("runs every target when the diff cannot read the base", () => {
    const pr = merge(noBase, (repo) => write(repo, "src/a.ts", "b\n"));
    const shallow = join(pr.root, "shallow");
    git(pr.root, "clone", "-q", "--depth", "1", `file://${pr.repo}`, shallow);
    expect(scan(pr, shallow)).not.toBe(AFFECTED);
  });

  it("runs every target when the pull request deletes a tracked file that a base ignore rule matches", () => {
    const pr = merge(
      (repo) => {
        write(repo, ".gitignore", "dist/\ngen/\n");
        write(repo, "gen/x.ts", "x\n");
        git(repo, "add", "--force", "gen/x.ts");
      },
      (repo) => {
        git(repo, "rm", "-q", "gen/x.ts");
        write(repo, ".gitignore", "dist/\n"); // the candidate drops the rule: only the base rules match
      },
    );
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("runs every target when an ignore rule matches a changed path in another case", () => {
    const pr = merge(
      (repo) => {
        write(repo, ".gitignore", "dist/\nGen/\n");
        write(repo, "gen/y.ts", "y\n");
      },
      (repo) => write(repo, "gen/y.ts", "z\n"),
    );
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("runs every target when only the root ignore rules that Nx reads match a changed path", () => {
    const pr = merge(
      (repo) => {
        write(repo, ".gitignore", "dist/\n*.gen.ts\n");
        write(repo, "src/.gitignore", "!keep.gen.ts\n"); // git re-includes the file; Nx reads no nested file
        write(repo, "src/keep.gen.ts", "k\n");
      },
      (repo) => write(repo, "src/keep.gen.ts", "l\n"),
    );
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });
});

/**
 * A `pnpm` stub for the canary scripts: `pnpm exec nx ...` and `pnpm exec turbo ...` answer from the
 * fixture. A full task list comes from `graph.json` (Nx) or `dry.json` (Turborepo) in the current
 * folder, so the base copy of the script answers with the base list. A dry run of a throwaway commit
 * answers with the tasks that `select.json` maps to the one file that the commit changes.
 */
const PNPM_STUB = `#!/usr/bin/env bash
set -eo pipefail
test "$1" = exec
shift
d=$STUB_DATA
echo "$*" >>"$d/calls"
case " $* " in *"$STUB_FAIL"*) test -z "$STUB_FAIL" || { echo "stub failure" >&2; exit 1; } ;; esac
case "$1 $2" in
  "nx run-many") cat graph.json ;;
  "nx affected")
    for a in "$@"; do case "$a" in --head=*) h=\${a#--head=} ;; esac; done
    f=$(git diff --name-only HEAD "$h")
    jq --arg f "$f" '{tasks: {tasks: ((.[$f] // []) | map({key: ., value: {id: ., target: {project: split(":")[0], target: split(":")[1]}}}) | from_entries)}}' "$d/select.json" ;;
  "nx show") jq --arg t "$5" '{files: .[$t]}' "$d/inputs.json" ;;
  "turbo --version") cat "$d/version" ;;
  "turbo run")
    if test -n "$TURBO_SCM_HEAD"; then
      f=$(git diff --name-only "$TURBO_SCM_BASE" "$TURBO_SCM_HEAD")
      jq --arg f "$f" '{tasks: ((.[$f] // []) | map({taskId: ., package: split("#")[0], task: split("#")[1], command: "run"}))}' "$d/select.json"
    else
      cat dry.json
    fi ;;
  "turbo ls")
    if test "$3" = --output=json; then jq '{packages: {items: [.[] | {name, path}]}}' "$d/ls.json"; else jq --arg p "$3" '{packages: [.[$p]]}' "$d/ls.json"; fi ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;

const GATED = ["lint", "test", "build"] as const;
const ROOTS: Readonly<Record<string, string>> = { core: "libs/core", web: "apps/web" };
const CORE_SOURCE = "libs/core/src/index.ts";
const WEB_SOURCE = "apps/web/src/main.ts";
const SOURCES: Readonly<Record<string, string>> = { core: CORE_SOURCE, web: WEB_SOURCE };

type Selection = Readonly<Record<string, ReadonlyArray<string>>>;

interface CanaryCase {
  readonly tool: "nx" | "turbo";
  /** The installed version: Nx in `node_modules/nx/package.json`, Turborepo from `turbo --version`. */
  readonly version?: string;
  /** Maps the complete selection to the one that the stub answers with. */
  readonly select?: (complete: Selection) => Selection;
  /** A gated task that the candidate drops from its full task list. */
  readonly drop?: string;
  /** A word of the stub arguments that makes the stub fail. */
  readonly fail?: string;
}

interface CanaryRun {
  readonly status: number | null;
  readonly stderr: string;
  readonly calls: string;
}

/**
 * Runs the extracted canary script of `tool` on a two-commit repository: `web` depends on `core`,
 * `global.json` is the one global input, and each project has the lint, test, and build tasks.
 */
function canary({
  tool,
  version,
  select = (complete) => complete,
  drop,
  fail = "",
}: CanaryCase): CanaryRun {
  const root = tempDir("ci-speed-canary-");
  const repo = join(root, "repo");
  const data = join(root, "data");
  const bin = join(root, "bin");
  for (const dir of [repo, data, bin]) mkdirSync(dir);
  const sep = tool === "nx" ? ":" : "#";
  const tasksOf = (projects: ReadonlyArray<string>) =>
    projects.flatMap((p) => GATED.map((t) => `${p}${sep}${t}`));
  const every = tasksOf(["core", "web"]);
  const listing = (ids: ReadonlyArray<string>) =>
    tool === "nx"
      ? {
          graph: {
            nodes: {
              core: { data: { root: ROOTS["core"] } },
              web: { data: { root: ROOTS["web"] } },
            },
            dependencies: { core: [], web: [{ source: "web", target: "core", type: "static" }] },
          },
          tasks: {
            tasks: Object.fromEntries(
              ids.map((id) => {
                const [project, target] = id.split(":");
                return [id, { id, target: { project, target } }];
              }),
            ),
          },
        }
      : {
          tasks: ids.map((id) => {
            const [pkg = "", task] = id.split("#");
            const dir = ROOTS[pkg] ?? "";
            const source = (SOURCES[pkg] ?? "").slice(dir.length + 1);
            return {
              taskId: id,
              task,
              package: pkg,
              command: `echo ${task}`,
              directory: dir,
              inputs: { [source]: "0" },
            };
          }),
        };
  const list = tool === "nx" ? "graph.json" : "dry.json";
  git(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "node_modules/\n");
  write(repo, "global.json", "{}\n");
  write(repo, CORE_SOURCE, "a\n");
  write(repo, WEB_SOURCE, "b\n");
  write(
    repo,
    tool === "nx" ? "nx.json" : "turbo.json",
    tool === "nx"
      ? '{ "namedInputs": { "sharedGlobals": ["{workspaceRoot}/global.json"] } }\n'
      : '{ "futureFlags": { "affectedUsingTaskInputs": true }, "globalDependencies": ["global.json"] }\n',
  );
  write(repo, list, JSON.stringify(listing(every)));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  write(repo, list, JSON.stringify(listing(every.filter((id) => id !== drop))));
  write(repo, "README.md", "candidate\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "candidate");
  if (tool === "nx") {
    write(repo, "node_modules/nx/package.json", JSON.stringify({ version: version ?? "24.1.1" }));
  } else {
    write(data, "version", `${version ?? "2.11.13"}\n`);
  }
  const complete: Selection = {
    "global.json": every,
    [CORE_SOURCE]: every,
    [WEB_SOURCE]: tasksOf(["web"]),
  };
  write(data, "select.json", JSON.stringify(select(complete)));
  write(
    data,
    "inputs.json",
    JSON.stringify(Object.fromEntries(every.map((id) => [id, [CORE_SOURCE, WEB_SOURCE]]))),
  );
  write(
    data,
    "ls.json",
    JSON.stringify({
      core: { name: "core", path: ROOTS["core"], dependents: ["web"] },
      web: { name: "web", path: ROOTS["web"], dependents: [] },
    }),
  );
  write(data, "calls", "");
  writeFileSync(join(bin, "pnpm"), PNPM_STUB, { mode: 0o755 });
  const script = bashBlock(
    "affected-and-hooks.md",
    "### Canaries on every gate run",
    tool === "nx" ? 0 : 1,
  );
  const run = spawnSync("bash", ["-c", script], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
      STUB_DATA: data,
      STUB_FAIL: fail,
      TMPDIR: root,
    },
  });
  if (run.error) throw run.error;
  return {
    status: run.status,
    stderr: run.stderr,
    calls: readFileSync(join(data, "calls"), "utf8"),
  };
}

const without = (selection: Selection, file: string, keep: (id: string) => boolean): Selection => ({
  ...selection,
  [file]: (selection[file] ?? []).filter(keep),
});

describe.skipIf(process.platform === "win32")("affected-and-hooks.md canary step", () => {
  for (const [tool, name, old] of [
    ["nx", "Nx", "23.4.0"],
    ["turbo", "Turborepo", "2.11.11"],
  ] as const) {
    const web = tool === "nx" ? "web:" : "web#";

    it(`${name}: passes a complete selection`, () => {
      const run = canary({ tool });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it(`${name}: runs every target when a global input does not select a gated task`, () => {
      const run = canary({
        tool,
        select: (s) => without(s, "global.json", (id) => id !== `${web}build`),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("a change to global.json does not select");
    });

    it(`${name}: runs every target when a shared dependency does not select a direct dependent`, () => {
      const run = canary({
        tool,
        select: (s) => without(s, CORE_SOURCE, (id) => !id.startsWith(web)),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(`a change to ${CORE_SOURCE} does not select`);
    });

    it(`${name}: runs every target when the candidate drops a gated task of the base`, () => {
      const run = canary({ tool, drop: `${web}build` });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("the candidate drops gated tasks of the base");
    });

    it(`${name}: runs every target with an unsupported version`, () => {
      const run = canary({ tool, version: old });
      expect(run.status).not.toBe(0);
      expect(run.calls).not.toContain("affected");
    });

    it(`${name}: runs every target when a selector command fails`, () => {
      const run = canary({ tool, fail: "affected" });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("stub failure");
    });
  }
});
