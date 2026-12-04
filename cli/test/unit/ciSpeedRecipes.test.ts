import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
  // A case-insensitive volume makes `git init` set core.ignoreCase; the scan sets its own value.
  git(repo, "config", "core.ignoreCase", "false");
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
const editSource = (repo: string) => write(repo, "src/a.ts", "b\n");

describe.skipIf(process.platform === "win32")("affected-and-hooks.md mode scan", () => {
  it("takes the affected branch for a clean source diff", () => {
    const pr = merge(noBase, editSource);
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
    const pr = merge(noBase, editSource);
    const shallow = join(pr.root, "shallow");
    git(pr.root, "clone", "-q", "--depth", "1", `file://${pr.repo}`, shallow);
    expect(scan(pr, shallow)).not.toBe(AFFECTED);
  });

  it("runs every target when the diff fails although both parents resolve", () => {
    const pr = merge(noBase, editSource);
    const tree = git(pr.repo, "rev-parse", "HEAD^1:src"); // only the base holds this tree
    unlinkSync(join(pr.repo, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    expect(git(pr.repo, "rev-parse", "--verify", "HEAD^1")).toBe(pr.base);
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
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
        git(repo, "add", "--force", "gen/y.ts");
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
        git(repo, "add", "--force", "src/keep.gen.ts");
      },
      (repo) => write(repo, "src/keep.gen.ts", "l\n"),
    );
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("runs every target when a root ignore file is a symbolic link", () => {
    const pr = merge((repo) => {
      write(repo, "rules/nx-ignore.txt", "src/\n"); // Nx reads this target; the probe reads the link text
      symlinkSync("rules/nx-ignore.txt", join(repo, ".nxignore"));
    }, editSource);
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("runs every target when a changed path holds a byte outside printable ASCII", () => {
    const pr = merge(noBase, (repo) => write(repo, "src/\u00e9.ts", "e\n"));
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });
});

/**
 * A `pnpm` stub for the canary scripts: `pnpm exec nx ...` and `pnpm exec turbo ...` answer from the
 * fixture. A full task list comes from `graph.json` (Nx) or `dry.json` (Turborepo) in the current
 * folder, plus the same file in each folder that `parts.txt` names, when it is there; so the base
 * copy answers with the base list. `turbo ls` answers from `ls.json` in the current folder. A dry run
 * of a throwaway commit answers with the tasks that `select.json` maps to the one changed file.
 */
const PNPM_STUB = `#!/usr/bin/env bash
set -eo pipefail
test "$1" = exec
shift
d=$STUB_DATA
echo "$*" >>"$d/calls"
if test -n "$STUB_FAIL"; then case " $* " in *"$STUB_FAIL"*) echo "stub failure" >&2; exit 1 ;; esac; fi
list() {
  files=$1
  if test -f parts.txt; then
    while IFS= read -r part; do if test -f "$part/$1"; then files="$files $part/$1"; fi; done <parts.txt
  fi
  jq -s "$2" $files
}
case "$1 $2" in
  "nx run-many")
    list graph.json 'reduce .[1:][] as $p (.[0]; .graph.nodes += $p.graph.nodes | .graph.dependencies += $p.graph.dependencies | .tasks.tasks += $p.tasks.tasks)' ;;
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
      list dry.json 'reduce .[1:][] as $p (.[0]; .tasks += $p.tasks)'
    fi ;;
  "turbo ls")
    if test "$3" = --output=json; then jq '{packages: {items: [.[] | {name, path}]}}' ls.json; else jq --arg p "$3" '{packages: [.[$p]]}' ls.json; fi ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;

const GATED = ["lint", "test", "build"] as const;
const ROOTS: Readonly<Record<string, string>> = {
  core: "libs/core",
  web: "apps/web",
  app: "apps/app",
  vendored: "vendor/sub",
};
const source = (project: string) => `${ROOTS[project] ?? project}/src/index.ts`;
const CORE_SOURCE = source("core");

type Tool = "nx" | "turbo";
type Selection = Readonly<Record<string, ReadonlyArray<string>>>;

/** The selector settings of one revision: global inputs, `[dependent, dependency]` edges, and task IDs. */
interface Model {
  readonly triggers: ReadonlyArray<string>;
  readonly edges: ReadonlyArray<readonly [string, string]>;
  readonly tasks: ReadonlyArray<string>;
  readonly parts: ReadonlyArray<string>;
}

const sepOf = (tool: Tool) => (tool === "nx" ? ":" : "#");
const tasksOf = (tool: Tool, projects: ReadonlyArray<string>) =>
  projects.flatMap((p) => GATED.map((t) => `${p}${sepOf(tool)}${t}`));

/** The task list file of `tool` for these task IDs and edges. */
function listing(tool: Tool, tasks: ReadonlyArray<string>, edges: Model["edges"]): string {
  const split = (id: string) => id.split(sepOf(tool)) as [string, string];
  const projects = [...new Set(tasks.map((id) => split(id)[0]))];
  if (tool === "nx") {
    return JSON.stringify({
      graph: {
        nodes: Object.fromEntries(projects.map((p) => [p, { data: { root: ROOTS[p] } }])),
        dependencies: Object.fromEntries(
          projects.map((p) => [
            p,
            edges
              .filter(([from]) => from === p)
              .map(([from, to]) => ({ source: from, target: to, type: "static" })),
          ]),
        ),
      },
      tasks: {
        tasks: Object.fromEntries(
          tasks.map((id) => [id, { id, target: { project: split(id)[0], target: split(id)[1] } }]),
        ),
      },
    });
  }
  return JSON.stringify({
    tasks: tasks.map((id) => {
      const [pkg, task] = split(id);
      return {
        taskId: id,
        task,
        package: pkg,
        command: `echo ${task}`,
        directory: ROOTS[pkg],
        inputs: { "src/index.ts": "0" },
      };
    }),
  });
}

/** Writes the selector settings of `model` into `repo`. */
function writeModel(repo: string, tool: Tool, model: Model): void {
  const list = tool === "nx" ? "graph.json" : "dry.json";
  write(repo, list, listing(tool, model.tasks, model.edges));
  write(repo, "parts.txt", model.parts.map((part) => `${part}\n`).join(""));
  if (tool === "nx") {
    const sharedGlobals = model.triggers.map((file) => `{workspaceRoot}/${file}`);
    write(repo, "nx.json", JSON.stringify({ namedInputs: { sharedGlobals } }));
    return;
  }
  write(
    repo,
    "turbo.json",
    JSON.stringify({
      futureFlags: { affectedUsingTaskInputs: true },
      globalDependencies: model.triggers,
    }),
  );
  const projects = ["core", "web", "app"];
  write(
    repo,
    "ls.json",
    JSON.stringify(
      Object.fromEntries(
        projects.map((p) => [
          p,
          {
            name: p,
            path: ROOTS[p],
            dependents: model.edges.filter(([, to]) => to === p).map(([from]) => from),
          },
        ]),
      ),
    ),
  );
}

interface CanaryCase {
  readonly tool: Tool;
  readonly mode: "inventory" | "canaries";
  /** The installed version: Nx in `node_modules/nx/package.json`, Turborepo from `turbo --version`. */
  readonly version?: string;
  /** Maps the complete selection to the one that the stub answers with. */
  readonly select?: (complete: Selection) => Selection;
  /** Maps the base settings to the candidate settings. */
  readonly candidate?: (base: Model) => Model;
  /** Whether the pull request holds the retirement label. */
  readonly retire?: boolean;
  /** A word of the stub arguments that makes the stub fail. */
  readonly fail?: string;
  /** Whether the base keeps a fourth package, `vendored`, in an unchanged submodule. */
  readonly submodule?: boolean;
}

interface CanaryRun {
  readonly status: number | null;
  readonly stderr: string;
  readonly calls: string;
  readonly output: string;
}

/**
 * Runs the extracted script of `tool` on a two-commit repository: `app` depends on `web`, `web` on
 * `core`, `global.json` is the one global input, and each project has the lint, test, and build tasks.
 */
function canary(c: CanaryCase): CanaryRun {
  const { tool, mode, select = (complete) => complete, candidate = (base) => base } = c;
  const root = tempDir("ci-speed-canary-");
  const repo = join(root, "repo");
  const data = join(root, "data");
  const bin = join(root, "bin");
  for (const dir of [repo, data, bin]) mkdirSync(dir);
  const every = tasksOf(tool, ["core", "web", "app"]);
  const base: Model = {
    triggers: ["global.json"],
    edges: [
      ["web", "core"],
      ["app", "web"],
    ],
    tasks: every,
    parts: c.submodule === true ? [ROOTS["vendored"] ?? ""] : [],
  };
  git(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "node_modules/\n");
  write(repo, "global.json", "{}\n");
  for (const project of ["core", "web", "app"]) write(repo, source(project), `${project}\n`);
  if (c.submodule === true) {
    const sub = join(root, "sub");
    mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    write(sub, "src/index.ts", "vendored\n");
    write(
      sub,
      tool === "nx" ? "graph.json" : "dry.json",
      listing(tool, tasksOf(tool, ["vendored"]), []),
    );
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "sub");
    git(repo, "submodule", "add", "-q", "../sub", ROOTS["vendored"] ?? "");
  }
  writeModel(repo, tool, base);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  writeModel(repo, tool, candidate(base));
  write(repo, "README.md", "candidate\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "candidate");
  if (tool === "nx") {
    write(repo, "node_modules/nx/package.json", JSON.stringify({ version: c.version ?? "24.1.1" }));
  } else {
    write(data, "version", `${c.version ?? "2.11.13"}\n`);
  }
  const complete: Selection = {
    "global.json": every,
    [CORE_SOURCE]: every,
    [source("web")]: tasksOf(tool, ["web", "app"]),
    [source("app")]: tasksOf(tool, ["app"]),
  };
  write(data, "select.json", JSON.stringify(select(complete)));
  write(
    data,
    "inputs.json",
    JSON.stringify(
      Object.fromEntries(every.map((id) => [id, [source(id.split(sepOf(tool))[0] ?? "")]])),
    ),
  );
  write(data, "calls", "");
  write(root, "output", "");
  writeFileSync(join(bin, "pnpm"), PNPM_STUB, { mode: 0o755 });
  const script = bashBlock(
    "affected-and-hooks.md",
    "### Canaries on every gate run",
    tool === "nx" ? 0 : 1,
  );
  const run = spawnSync("bash", ["-c", script, tool, mode], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
      STUB_DATA: data,
      STUB_FAIL: c.fail ?? "",
      RETIRE: c.retire === true ? "true" : "false",
      GITHUB_OUTPUT: join(root, "output"),
      TMPDIR: root,
    },
  });
  if (run.error) throw run.error;
  return {
    status: run.status,
    stderr: run.stderr,
    calls: readFileSync(join(data, "calls"), "utf8"),
    output: readFileSync(join(root, "output"), "utf8"),
  };
}

describe.skipIf(process.platform === "win32")("affected-and-hooks.md canary step", () => {
  for (const [tool, name, old] of [
    ["nx", "Nx", "23.4.0"],
    ["turbo", "Turborepo", "2.11.11"],
  ] as const) {
    const id = (project: string, task: string) => `${project}${sepOf(tool)}${task}`;

    it(`${name}: passes a complete selection and inventory`, () => {
      for (const mode of ["inventory", "canaries"] as const) {
        const run = canary({ tool, mode });
        expect(run.stderr).toBe("");
        expect(run.status).toBe(0);
      }
    });

    it(`${name}: runs every target when a global input does not select a gated task`, () => {
      const run = canary({
        tool,
        mode: "canaries",
        select: (s) => ({
          ...s,
          "global.json": (s["global.json"] ?? []).filter((t) => t !== id("web", "build")),
        }),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("a change to global.json does not select");
    });

    it(`${name}: runs every target when a shared dependency does not select a transitive dependent`, () => {
      const run = canary({
        tool,
        mode: "canaries",
        select: (s) => ({ ...s, [CORE_SOURCE]: tasksOf(tool, ["core", "web"]) }),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(`a change to ${CORE_SOURCE} does not select`);
      expect(run.stderr).toContain(id("app", "test"));
    });

    it(`${name}: runs every target when the candidate drops a trigger that the base declares`, () => {
      const run = canary({
        tool,
        mode: "canaries",
        candidate: (base) => ({ ...base, triggers: [] }),
        select: (s) => ({ ...s, "global.json": tasksOf(tool, ["web"]) }),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("a change to global.json does not select");
    });

    it(`${name}: runs every target when the candidate drops a dependency edge of the base`, () => {
      const run = canary({
        tool,
        mode: "canaries",
        candidate: (base) => ({ ...base, edges: [["web", "core"]] }),
        select: (s) => ({
          ...s,
          [CORE_SOURCE]: tasksOf(tool, ["core", "web"]),
          [source("web")]: tasksOf(tool, ["web"]),
        }),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(`a change to ${CORE_SOURCE} does not select`);
      expect(run.stderr).toContain(id("app", "test"));
    });

    it(`${name}: runs every target with an unsupported version`, () => {
      const run = canary({ tool, mode: "canaries", version: old });
      expect(run.status).not.toBe(0);
      expect(run.calls).not.toContain("affected");
    });

    it(`${name}: runs every target when a selector command fails`, () => {
      const run = canary({ tool, mode: "canaries", fail: "affected" });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("stub failure");
    });

    it(`${name}: fails the gate when the candidate drops a gated task of the base`, () => {
      const drop = id("web", "build");
      const run = canary({
        tool,
        mode: "inventory",
        candidate: (base) => ({ ...base, tasks: base.tasks.filter((t) => t !== drop) }),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("the candidate drops gated tasks of the base");
      expect(run.output).toBe(`blocked=${drop}\n`);
    });

    it(`${name}: runs every target for a dropped task with the retirement label`, () => {
      const drop = id("web", "build");
      const run = canary({
        tool,
        mode: "inventory",
        retire: true,
        candidate: (base) => ({ ...base, tasks: base.tasks.filter((t) => t !== drop) }),
      });
      expect(run.status).not.toBe(0);
      expect(run.output).toBe("");
    });

    it(`${name}: keeps the tasks of an unchanged submodule package in the base inventory`, () => {
      const run = canary({
        tool,
        mode: "inventory",
        submodule: true,
        candidate: (base) => ({ ...base, parts: [] }),
      });
      expect(run.status).not.toBe(0);
      expect(run.output).toBe(`blocked=${tasksOf(tool, ["vendored"]).sort().join(" ")}\n`);
    });
  }
});
