import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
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

function bashBlock(file: string, heading: string): string {
  const text = readFileSync(join(REFERENCES, file), "utf8");
  const section = text.indexOf(`\n${heading}\n`);
  if (section < 0) throw new Error(`missing heading "${heading}" in ${file}`);
  const fence = "\n```bash\n";
  const open = text.indexOf(fence, section);
  if (open < 0) throw new Error(`missing bash block after "${heading}" in ${file}`);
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
  const run = spawnSync("bash", ["--norc", "--noprofile", "-c", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      BASH_ENV: undefined,
      ENV: undefined,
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

describe("ci-speed workflow snippets", () => {
  it("pin each action to a full commit SHA with its tag in a comment", () => {
    const files = [
      join(dirname(REFERENCES), "SKILL.md"),
      ...readdirSync(REFERENCES)
        .filter((name) => name.endsWith(".md"))
        .map((name) => join(REFERENCES, name)),
    ];
    const floating = files.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/```ya?ml\n([\s\S]*?)\n```/g)].flatMap(([, block]) =>
        [...block!.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/gm)]
          .filter(
            ([, ref, rest]) =>
              !ref!.startsWith("./") && !(/@[0-9a-f]{40}$/.test(ref!) && /^\s+# v\d/.test(rest!)),
          )
          .map(([line]) => `${file}: ${line!.trim()}`),
      ),
    );
    expect(
      floating,
      "pin each action of a snippet to a full commit SHA and keep the tag in a comment (`uses: owner/action@<sha> # vN`)",
    ).toEqual([]);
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

/**
 * The one child environment of fixture setup and the scan. Like `cli/test/lib/gitSandbox.ts`, it
 * clears the inherited git variables before it sets its own: a git hook exports `GIT_DIR` and
 * `GIT_INDEX_FILE`, and they would point each fixture command at the caller's repository. It
 * clears every `GIT_*` name, so the repository-selection, index, and configuration overrides
 * (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`) go too.
 */
function gitEnv(extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return { ...env, ...GIT_ENV, ...extra };
}

function git(cwd: string, ...args: ReadonlyArray<string>): string {
  const run = spawnSync("git", ["-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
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

/**
 * Runs the mode scan with no startup file: `--norc` skips the `.bashrc` that some Bash builds read
 * for an SSH session, `--noprofile` the login files, and `BASH_ENV` and `ENV` are unset. An absent
 * `head` leaves `HEAD_SHA` unset, because spawnSync drops undefined values. `extra` adds or
 * replaces each variable of the scan except `BASH_ENV` and `ENV`, which stay unset.
 */
function scan(
  { base, head }: { readonly base: string; readonly head?: string },
  cwd: string,
  extra: Readonly<Record<string, string>> = {},
): number | null {
  const recipe = bashBlock("affected-and-hooks.md", "### Mode scan");
  const run = spawnSync("bash", ["--norc", "--noprofile", "-c", recipe], {
    cwd,
    encoding: "utf8",
    env: gitEnv({ BASE_SHA: base, HEAD_SHA: head, ...extra, BASH_ENV: undefined, ENV: undefined }),
  });
  if (run.error) throw run.error;
  return run.status;
}

const AFFECTED = 0;
const noBase = () => undefined;
const addSubmodule = (repo: string) => git(repo, "submodule", "add", "-q", "../sub", "vendor/sub");
const editSource = (repo: string) => write(repo, "src/a.ts", "b\n");
/** A submodule that `.gitmodules` hides from a default diff with `ignore = all`. */
const addIgnoredSubmodule = (repo: string) => {
  addSubmodule(repo);
  git(repo, "config", "-f", ".gitmodules", "submodule.vendor/sub.ignore", "all");
};
/** A new commit in the submodule, staged as the new gitlink of `vendor/sub`. */
const updateSubmodule = (repo: string) => {
  const sub = join(repo, "vendor", "sub");
  git(sub, "commit", "-q", "--allow-empty", "-m", "next");
  git(repo, "update-index", "--cacheinfo", `160000,${git(sub, "rev-parse", "HEAD")},vendor/sub`);
};

describe.skipIf(process.platform === "win32")("affected-and-hooks.md mode scan", () => {
  it("takes the affected branch for a clean source diff", () => {
    const pr = merge(noBase, editSource);
    expect(scan(pr, pr.repo)).toBe(AFFECTED);
  });

  /**
   * Bash built with `SSH_SOURCE_BASHRC` (Debian, Ubuntu) reads `~/.bashrc` in a non-interactive
   * shell that `SSH_CLIENT` marks as started by sshd below shell level 2. The fixture startup file
   * leaves a marker and moves the shell out of the repository.
   */
  it("runs without the startup file of an SSH session", () => {
    const pr = merge(noBase, editSource);
    const home = join(pr.root, "home");
    const marker = join(home, "bashrc-ran");
    write(home, ".bashrc", ': > "$HOME/bashrc-ran"\ncd /\n');
    const ssh = { HOME: home, SSH_CLIENT: "192.0.2.1 50000 22", SHLVL: "0" };
    expect(scan(pr, pr.repo, ssh)).toBe(AFFECTED);
    expect(existsSync(marker), "the scan read .bashrc").toBe(false);
  });

  /** `--norc` does not stop `BASH_ENV`, so a caller that passes one must not get it to the scan. */
  it("runs without a BASH_ENV startup file that the caller passes", () => {
    const pr = merge(noBase, editSource);
    const startup = join(pr.root, "bash-env.sh");
    write(pr.root, "bash-env.sh", ': > "$BASH_ENV.ran"\ncd /\n');
    expect(scan(pr, pr.repo, { BASH_ENV: startup })).toBe(AFFECTED);
    expect(existsSync(`${startup}.ran`), "the scan ran the BASH_ENV file").toBe(false);
  });

  it("selects the unfiltered command when the pull request adds a gitlink", () => {
    const pr = merge(noBase, addSubmodule);
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("selects the unfiltered command when the pull request removes a gitlink", () => {
    const pr = merge(addSubmodule, (repo) => git(repo, "rm", "-q", "vendor/sub"));
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("selects the unfiltered command for a gitlink update that .gitmodules ignores", () => {
    const pr = merge(addIgnoredSubmodule, updateSubmodule);
    expect(git(pr.repo, "diff", "--raw", "HEAD^1", "HEAD")).toBe(""); // hidden from a default diff
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it.each([
    ["the base", (pr: Merge) => ({ base: pr.head, head: pr.head })],
    ["the head", (pr: Merge) => ({ base: pr.base, head: pr.base })],
  ])("selects the unfiltered command when %s of the event is not its parent", (_, event) => {
    const pr = merge(noBase, editSource);
    expect(git(pr.repo, "rev-parse", "HEAD^1", "HEAD^2")).toBe(`${pr.base}\n${pr.head}`);
    expect(scan(event(pr), pr.repo)).not.toBe(AFFECTED);
  });

  it("selects the unfiltered command when the diff cannot read the base", () => {
    const pr = merge(noBase, editSource);
    const shallow = join(pr.root, "shallow");
    git(pr.root, "clone", "-q", "--depth", "1", pathToFileURL(pr.repo).href, shallow);
    expect(scan(pr, shallow)).not.toBe(AFFECTED);
  });

  it("selects the unfiltered command when the diff fails although both parents resolve", () => {
    const pr = merge(noBase, editSource);
    const tree = git(pr.repo, "rev-parse", "HEAD^1:src"); // only the base holds this tree
    unlinkSync(join(pr.repo, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    expect(git(pr.repo, "rev-parse", "--verify", "HEAD^1")).toBe(pr.base);
    expect(scan(pr, pr.repo)).not.toBe(AFFECTED);
  });

  it("selects the unfiltered command on a checkout without a second parent when HEAD_SHA is unset", () => {
    const pr = merge(noBase, editSource);
    git(pr.repo, "checkout", "-q", "pr"); // the branch tip: parent 1 is the base, no parent 2
    expect(git(pr.repo, "rev-parse", "--verify", "HEAD^1")).toBe(pr.base);
    expect(scan({ base: pr.base }, pr.repo)).not.toBe(AFFECTED);
  });

  /** The caller has a staged file, so that a write through `GIT_INDEX_FILE` changes its index. */
  it("keeps an inherited GIT_DIR away from the calling repository", () => {
    const caller = tempDir("ci-speed-caller-");
    git(caller, "init", "-q", "-b", "main");
    git(caller, "commit", "-q", "--allow-empty", "-m", "caller");
    write(caller, "staged.txt", "staged\n");
    git(caller, "add", "staged.txt");
    const index = join(caller, ".git", "index");
    const before = { head: git(caller, "rev-parse", "HEAD"), index: readFileSync(index) };
    vi.stubEnv("GIT_DIR", join(caller, ".git"));
    vi.stubEnv("GIT_INDEX_FILE", index);
    try {
      const pr = merge(noBase, editSource);
      expect(scan(pr, pr.repo)).toBe(AFFECTED);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(index).equals(before.index)).toBe(true);
    expect(git(caller, "rev-parse", "HEAD")).toBe(before.head);
    expect(git(caller, "rev-list", "--all", "--count")).toBe("1");
  });
});
