/**
 * The shipped shell that reads instruction files from the merge base: the
 * base-instructions block of plan-manager phase 6 and the base read of
 * code-review. Both read each file through the base-blob helper, and both must
 * give a symlink the text of its target in the base tree. The snippets come
 * from the live skill files and call `docks-kit plan base-blob` through a
 * `docks-kit` shim on PATH.
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { Effect, FileSystem, Layer } from "effect";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { type SnapshotTestInputs, writeSnapshot } from "../../../src/plan/checkout";
import { PlanFiles, PlanProcess } from "../../../src/plan/services";

import {
  PATHS_ARE_BYTES,
  PLAN_CLI_HOST_SUPPORTED,
  UNICODE_PATHS_SKIP,
  docksKitShimEnv,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

type Env = Readonly<Record<string, string>>;

// A git hook exports the first three, and they would point every command at the caller's repository. The others set a
// replacement, fetch, attribute, or config policy; each tested block and helper sets its own, and a case that tests an
// outside setting passes it on its own.
const INHERITED_GIT_KEYS: ReadonlyArray<string> = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_NO_LAZY_FETCH",
  "GIT_ATTR_SOURCE",
  "GIT_LITERAL_PATHSPECS",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG",
  "GIT_GRAFT_FILE",
  "GIT_DEFAULT_HASH",
];

// A private HOME and XDG_CONFIG_HOME for every fixture process, so no user config or attribute file of the caller
// applies; GIT_ATTR_NOSYSTEM keeps the system attribute file out as well.
const FIXTURE_HOME = realpathSync(mkdtempSync(join(tmpdir(), "base-instructions-home-")));
afterAll(() => rmSync(FIXTURE_HOME, { recursive: true, force: true }));

const GIT_ENV: Env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !INHERITED_GIT_KEYS.includes(entry[0]),
    ),
  ),
  HOME: FIXTURE_HOME,
  XDG_CONFIG_HOME: join(FIXTURE_HOME, "config"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Base instructions test",
  GIT_AUTHOR_EMAIL: "base-instructions@example.invalid",
  GIT_COMMITTER_NAME: "Base instructions test",
  GIT_COMMITTER_EMAIL: "base-instructions@example.invalid",
  LC_ALL: "C",
};

function sh(cwd: string, script: string, env: Env = {}): SpawnSyncReturns<string> {
  return spawnSync("bash", ["-c", script], {
    cwd,
    env: { ...GIT_ENV, ...env },
    encoding: "utf8",
  });
}

function git(cwd: string, ...args: ReadonlyArray<string>): string {
  const result = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

function put(repo: string, file: string, text: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function link(repo: string, file: string, target: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  symlinkSync(target, join(repo, file));
}

/** A scratch root, its repository, and the variables that the snippets need. */
type Repo = {
  readonly root: string;
  readonly repo: string;
  readonly base: string;
  readonly env: Env;
};

// The base commit holds a root AGENTS.md and a CLAUDE.md link to it, as the benchmark fixture does, and links that
// resolve from the link's folder, a two-link chain, and links that are dangling, outside the tree, absolute, or a
// loop. The head commit changes AGENTS.md and adds src/lib/b.mjs. The working tree changes dirty/a.mjs and adds the
// untracked untracked/new.mjs; both folders hold their own base rules, which the block must not copy, because it reads
// changed paths from commits only.
// deep/ holds a chain of 8 links and a chain of 9 links, which both resolve; no changed path is in deep/.
// The head blob bin.dat: a NUL, the byte 0xff, which is not UTF-8, and text.
const BINARY_BLOB = Buffer.from([0x00, 0xff, 0x0a, 0x41, 0x00]);
const SHARED = "# Shared rules\n";
const EXPECTED = new Map<string, string | null>([
  [":(exclude)src/AGENTS.md", null],
  [":(exclude)src/CLAUDE.md", null],
  [":(exclude)src/REVIEW.md", null],
  ["AGENTS.md", "# Root rules at the base\n"],
  ["CLAUDE.md", "# Root rules at the base\n"],
  ["REVIEW.md", null],
  ["src/AGENTS.md", SHARED],
  ["src/CLAUDE.md", null],
  ["src/REVIEW.md", "# Review rules at the base\n"],
  ["src/lib/AGENTS.md", SHARED],
  ["src/lib/CLAUDE.md", null],
  ["src/lib/REVIEW.md", null],
  ["src/x\ny/AGENTS.md", null],
  ["src/x\ny/CLAUDE.md", null],
  ["src/x\ny/REVIEW.md", null],
  ["sub/AGENTS.md", "# Sub rules\n"],
  ["sub/CLAUDE.md", null],
  ["sub/REVIEW.md", null],
]);

function newRepo(): { readonly root: string; readonly repo: string; readonly env: Env } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "base-instructions-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  return { root, repo, env: docksKitShimEnv(root) };
}

function commitBase(repo: string): string {
  git(repo, "commit", "-q", "-m", "base");
  return git(repo, "rev-parse", "HEAD").trim();
}

// Commits every change of the working tree as the reviewed head, which the plan-manager block reads.
function commitHead(repo: string): void {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "head");
}

function instructionRepo(): Repo {
  const { root, repo, env } = newRepo();
  put(repo, "AGENTS.md", "# Root rules at the base\n");
  link(repo, "CLAUDE.md", "AGENTS.md");
  link(repo, "REVIEW.md", "missing.md");
  put(repo, "docs/rules.md", SHARED);
  link(repo, "src/AGENTS.md", "../docs/rules.md");
  link(repo, "src/CLAUDE.md", "../../outside.md");
  put(repo, "src/REVIEW.md", "# Review rules at the base\n");
  put(repo, "src/a.mjs", "export const a = 1;\n");
  put(repo, "dirty/AGENTS.md", "# Dirty rules at the base\n");
  put(repo, "dirty/a.mjs", "export const a = 1;\n");
  put(repo, "untracked/AGENTS.md", "# Untracked rules at the base\n");
  link(repo, "src/lib/AGENTS.md", "../AGENTS.md");
  link(repo, "src/lib/CLAUDE.md", "/etc/hosts");
  link(repo, "src/lib/REVIEW.md", "REVIEW.md");
  put(repo, "deep/rules.md", "# Deep rules\n");
  put(repo, "flags.dat", "off\n");
  // Numeric lines, which the size count must not read as numstat fields.
  put(repo, "count.txt", "100\n");
  for (let hop = 1; hop <= 8; hop += 1) {
    link(repo, `deep/a${hop}`, hop === 8 ? "rules.md" : `a${hop + 1}`);
  }
  link(repo, "deep/AGENTS.md", "a2");
  link(repo, "deep/CLAUDE.md", "a1");
  // sub/mod is a gitlink (a submodule commit), which the head commit moves; its folder is empty, as for a submodule
  // that is not checked out.
  put(repo, "sub/AGENTS.md", "# Sub rules\n");
  mkdirSync(join(repo, "sub/mod"));
  git(repo, "add", "-A");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub/mod`);
  const base = commitBase(repo);
  put(repo, "AGENTS.md", "# Root rules of the head\n");
  put(repo, "src/a.mjs", "export const a = 3;\n");
  put(repo, "src/lib/b.mjs", "export const b = 1;\n");
  // The committed attributes select the diff driver `mjs` for src/lib/, which no isolated setting defines, and mark
  // the text file flags.dat binary, which no patch may follow: each patch shows both sides of its change as text.
  put(repo, ".gitattributes", "src/lib/*.mjs diff=mjs\nflags.dat binary\n");
  put(repo, "flags.dat", "on\n");
  put(repo, "count.txt", "1\n");
  // A blob with a NUL and a byte that is not UTF-8, which the snapshot writes byte for byte.
  writeFileSync(join(repo, "bin.dat"), BINARY_BLOB);
  // A folder whose name is pathspec magic: as a pathspec, `:(exclude)src/a.mjs` would drop src/a.mjs from a focus diff.
  put(repo, ":(exclude)src/a.mjs", "export const excluded = 1;\n");
  // An executable script and a name with a line break, for the source snapshot.
  put(repo, "src/run.sh", "echo run\n");
  chmodSync(join(repo, "src/run.sh"), 0o755);
  // A folder name with a line break, so the base-instructions manifest quotes its paths with quote-path.
  put(repo, "src/x\ny/z.mjs", "export const x = 1;\n");
  git(repo, "add", "-A");
  git(repo, "update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub/mod`);
  git(repo, "commit", "-q", "-m", "head");
  put(repo, "dirty/a.mjs", "export const a = 2;\n");
  put(repo, "untracked/new.mjs", "export const c = 1;\n");
  return { root, repo, base, env };
}

// The base commit holds links whose targets test the path rules: a root link to `../outside.md`, a folder link to
// `..` (the root folder, whose first entry is a regular AGENTS.md), an empty target, and targets with `./` and `..`
// segments, also in a nested folder. The head commit adds a file in tools/ and in src/lib/.
const EDGE_REVIEW = "# Src review rules\n";
const EDGE_EXPECTED = new Map<string, string | null>([
  ["AGENTS.md", "# Edge root rules\n"],
  ["CLAUDE.md", null],
  ["REVIEW.md", null],
  ["src/AGENTS.md", null],
  ["src/CLAUDE.md", null],
  ["src/REVIEW.md", EDGE_REVIEW],
  ["src/lib/AGENTS.md", "# Lib rules\n"],
  ["src/lib/CLAUDE.md", EDGE_REVIEW],
  ["src/lib/REVIEW.md", null],
  ["tools/AGENTS.md", null],
  ["tools/CLAUDE.md", null],
  ["tools/REVIEW.md", EDGE_REVIEW],
]);

// The output of `git <args>` in `repo` with the standard input `input`.
function gitInput(repo: string, input: string, ...args: ReadonlyArray<string>): string {
  const result = spawnSync("git", args, { cwd: repo, env: GIT_ENV, input, encoding: "utf8" });
  expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

// The base holds instruction files in the folders Docs and docs, which are one name on a volume that folds case, and
// the head changes a file in each folder, so the base-instructions block copies both. Git objects make both commits,
// so the fixture does not depend on a volume that keeps the two names apart.
function aliasRepo(): Repo {
  const { root, repo, env } = newRepo();
  const blob = (text: string): string => gitInput(repo, text, "hash-object", "-w", "--stdin");
  const folder = (rules: string, file: string, text: string): string =>
    gitInput(
      repo,
      `100644 blob ${blob(rules)}\tAGENTS.md\n100644 blob ${blob(text)}\t${file}\n`,
      "mktree",
    );
  const commit = (upper: string, lower: string, ...parent: ReadonlyArray<string>): string =>
    gitInput(
      repo,
      "",
      "commit-tree",
      gitInput(repo, `040000 tree ${upper}\tDocs\n040000 tree ${lower}\tdocs\n`, "mktree"),
      "-m",
      parent.length ? "head" : "base",
      ...parent.flatMap((oid) => ["-p", oid]),
    );
  const base = commit(
    folder("# Upper rules\n", "a.md", "a\n"),
    folder("# Lower rules\n", "b.md", "b\n"),
  );
  const head = commit(
    folder("# Upper rules\n", "a.md", "a 2\n"),
    folder("# Lower rules\n", "b.md", "b 2\n"),
    base,
  );
  git(repo, "update-ref", "HEAD", head);
  return { root, repo, base, env };
}

// PATH of `env` with a fixture `mkdir` first that acts as on a volume that folds case: when the parent folder holds
// the new name in another case, it fails as for an existing folder (with `-p`, it succeeds and makes nothing), or,
// with FOLD_MKDIR=link, it makes the new name that folder, so a file under the new name is the file under the
// existing name.
function foldingMkdirEnv(root: string, env: Env): Env {
  const bin = join(root, "folding-bin");
  mkdirSync(bin);
  const path = env["PATH"] ?? "";
  writeFileSync(
    join(bin, "mkdir"),
    [
      "#!/bin/sh",
      "for last; do :; done; parent=${last%/*}; name=${last##*/}",
      "key=$(printf '%s' \"$name\" | tr 'A-Z' 'a-z')",
      'for entry in "$parent"/*; do',
      "  other=${entry##*/}",
      '  if [ "$other" != "$name" ] && [ "$(printf \'%s\' "$other" | tr \'A-Z\' \'a-z\')" = "$key" ]; then',
      '    [ "$FOLD_MKDIR" = link ] && exec ln -s "$other" "$last"',
      '    [ "$1" = -p ] && exit 0',
      "    echo \"mkdir: cannot create directory '$last': File exists\" >&2; exit 1",
      "  fi",
      "done",
      `PATH='${path}' exec mkdir "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "mkdir"), 0o755);
  return { PATH: `${bin}${delimiter}${path}` };
}

function edgeRepo(): Repo {
  const { root, repo, env } = newRepo();
  put(repo, "AGENTS.md", "# Edge root rules\n");
  link(repo, "CLAUDE.md", "../outside.md");
  put(repo, "src/REVIEW.md", EDGE_REVIEW);
  put(repo, "src/lib/rules.md", "# Lib rules\n");
  link(repo, "src/lib/AGENTS.md", "./rules.md");
  link(repo, "src/lib/CLAUDE.md", "./../REVIEW.md");
  link(repo, "tools/AGENTS.md", "..");
  link(repo, "tools/REVIEW.md", "./../src/./REVIEW.md");
  git(repo, "add", "-A");
  // A file system cannot hold a link with an empty target, so the index gets it directly.
  const empty = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo,
    env: GIT_ENV,
    input: "",
    encoding: "utf8",
  });
  expect(empty.status, empty.stderr).toBe(0);
  git(
    repo,
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${empty.stdout.trim()},tools/CLAUDE.md`,
  );
  const base = commitBase(repo);
  put(repo, "tools/x.mjs", "export const x = 1;\n");
  put(repo, "src/lib/x.mjs", "export const x = 1;\n");
  commitHead(repo);
  return { root, repo, base, env };
}

// The longest chain that git and Linux follow is 40 links.
const MAX_LINKS = 40;

// Links chain/<first> -> <prefix>1 -> ... -> <prefix><count - 1> -> ../src/REVIEW.md, a chain of `count` links.
function linkChain(repo: string, first: string, prefix: string, count: number): void {
  const names = [first, ...Array.from({ length: count - 1 }, (_, i) => `${prefix}${i + 1}`)];
  for (const [i, name] of names.entries()) {
    link(repo, `chain/${name}`, names[i + 1] ?? "../src/REVIEW.md");
  }
}

// The base commit holds the folder links docs -> src and lnk -> src/lib, the folder links la -> lb and lb -> la (a
// loop), the gitlink mod, and chains of 40 and 41 links. The head commit adds a file in tools/ and in chain/.
const FOLDER_REVIEW = "# Src review rules\n";
const FOLDER_LIB = "# Lib rules\n";
const FOLDER_EXPECTED = new Map<string, string | null>([
  ["AGENTS.md", "# Folder root rules\n"],
  // docs/REVIEW.md: a path through the folder link docs -> src.
  ["CLAUDE.md", FOLDER_REVIEW],
  // mod/REVIEW.md: a path through a gitlink.
  ["REVIEW.md", null],
  // 40 links.
  ["chain/AGENTS.md", FOLDER_REVIEW],
  // 41 links.
  ["chain/CLAUDE.md", null],
  // ../src/REVIEW.md/x: a file used as a folder.
  ["chain/REVIEW.md", null],
  // ../docs/lib/rules.md: a folder link in the target of a link.
  ["tools/AGENTS.md", FOLDER_LIB],
  // ../lnk/../REVIEW.md: `..` after the folder link lnk -> src/lib goes to src, not to the root.
  ["tools/CLAUDE.md", FOLDER_REVIEW],
  // ../la/REVIEW.md: a loop through folder links.
  ["tools/REVIEW.md", null],
]);

function folderRepo(): Repo {
  const { root, repo, env } = newRepo();
  put(repo, "AGENTS.md", "# Folder root rules\n");
  put(repo, "src/REVIEW.md", FOLDER_REVIEW);
  put(repo, "src/lib/rules.md", FOLDER_LIB);
  link(repo, "docs", "src");
  link(repo, "lnk", "src/lib");
  link(repo, "la", "lb");
  link(repo, "lb", "la");
  link(repo, "CLAUDE.md", "docs/REVIEW.md");
  link(repo, "REVIEW.md", "mod/REVIEW.md");
  linkChain(repo, "AGENTS.md", "c", MAX_LINKS);
  linkChain(repo, "CLAUDE.md", "d", MAX_LINKS + 1);
  link(repo, "chain/REVIEW.md", "../src/REVIEW.md/x");
  link(repo, "tools/AGENTS.md", "../docs/lib/rules.md");
  link(repo, "tools/CLAUDE.md", "../lnk/../REVIEW.md");
  link(repo, "tools/REVIEW.md", "../la/REVIEW.md");
  git(repo, "add", "-A");
  // A gitlink names a commit of another repository; an empty folder stands for a submodule that is not checked out.
  mkdirSync(join(repo, "mod"));
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},mod`);
  const base = commitBase(repo);
  put(repo, "tools/x.mjs", "export const x = 1;\n");
  put(repo, "chain/n.mjs", "export const n = 1;\n");
  commitHead(repo);
  return { root, repo, base, env };
}

// Names that end in a newline. Each pair of names, with and without the newline, holds different rules, so a read
// that drops the newline gives the wrong rules. AGENTS.md links to `rules.md\n`, the folder link docs links to the
// folder `src\n`, and CLAUDE.md links to docs/REVIEW.md. The head commit adds a file in the folder `lib\n`.
const NEWLINE_RULES = "# Rules of the name that ends in a newline\n";
const PLAIN_RULES = "# Rules of the name without the newline\n";
const NEWLINE_EXPECTED = new Map<string, string | null>([
  ["AGENTS.md", NEWLINE_RULES],
  ["CLAUDE.md", NEWLINE_RULES],
  ["REVIEW.md", null],
  ["lib\n/AGENTS.md", NEWLINE_RULES],
  ["lib\n/CLAUDE.md", null],
  ["lib\n/REVIEW.md", null],
]);

function newlineRepo(): Repo {
  const { root, repo, env } = newRepo();
  for (const [plain, newline] of [
    ["rules.md", "rules.md\n"],
    ["src/REVIEW.md", "src\n/REVIEW.md"],
    ["lib/AGENTS.md", "lib\n/AGENTS.md"],
  ] as const) {
    put(repo, plain, PLAIN_RULES);
    put(repo, newline, NEWLINE_RULES);
  }
  link(repo, "AGENTS.md", "rules.md\n");
  link(repo, "docs", "src\n");
  link(repo, "CLAUDE.md", "docs/REVIEW.md");
  git(repo, "add", "-A");
  const base = commitBase(repo);
  put(repo, "lib\n/x.mjs", "export const x = 1;\n");
  commitHead(repo);
  return { root, repo, base, env };
}

// The bytes of `text`, one byte per character, so that `\xff` is the byte 0xff, which is no UTF-8 text.
function bytes(text: string): Buffer {
  return Buffer.from(text, "latin1");
}

// `<dir>/<name>` with the raw bytes of `name`.
function rawPath(dir: string, name: string): Buffer {
  return Buffer.concat([Buffer.from(`${dir}/`, "utf8"), bytes(name)]);
}

function blobOf(text: string): string {
  const result = spawnSync("git", ["hash-object", "--stdin"], {
    env: GIT_ENV,
    input: text,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

const NON_UTF8_SKIP = "the file system rejects a file name that is not UTF-8";

// The isolated review repository and source-snapshot need git 2.45 or later (GIT_NO_LAZY_FETCH). With an older git,
// their cases skip; the version refusals run with any git, through a git shim (gitShimEnv).
const GIT_VERSION = /^git version (\d+)\.(\d+)/.exec(
  spawnSync("git", ["--version"], { env: GIT_ENV, encoding: "utf8" }).stdout,
);
const REVIEW_GIT =
  GIT_VERSION !== null &&
  (Number(GIT_VERSION[1]) > 2 || (Number(GIT_VERSION[1]) === 2 && Number(GIT_VERSION[2]) >= 45));
const REVIEW_GIT_SKIP =
  "this git is older than 2.45, which the isolated review repository and source-snapshot need";

/**
 * PATH with a git shim of the fixture in `root/name` first: the shim runs the shell command `answer` when an argument
 * is `--version`, and the real git otherwise.
 */
function gitShimEnv(root: string, name: string, answer: string, env: Env): Env {
  const bin = join(root, name);
  mkdirSync(bin);
  const realGit = sh(root, "command -v git", env).stdout.trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor arg do\n  [ "$arg" = --version ] && { ${answer}; }\ndone\nexec '${realGit}' "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return { PATH: `${bin}${delimiter}${env["PATH"] ?? ""}` };
}

// Names with the byte 0xff, which is no UTF-8 text. AGENTS.md links to `rules-\xff.md`, and `rules-\uFFFD.md` (the
// name that a lossy decode gives) holds other rules, so a read that decodes the target reads the wrong file.
// CLAUDE.md links to REVIEW.md in the folder `docs-\xff`. The head commit adds a root file.
const RAW_RULES = "# Rules of a name that is not UTF-8\n";
const RAW_REVIEW = "# Review rules in a folder that is not UTF-8\n";
const RAW_EXPECTED = new Map<string, string | null>([
  ["AGENTS.md", RAW_RULES],
  ["CLAUDE.md", RAW_REVIEW],
  ["REVIEW.md", null],
]);

// The repository, or undefined when the file system rejects a name that is not UTF-8 (APFS, for example).
function rawRepo(): Repo | undefined {
  const { root, repo, env } = newRepo();
  try {
    writeFileSync(rawPath(root, "probe-\xff"), "");
  } catch {
    return undefined;
  }
  writeFileSync(rawPath(repo, "rules-\xff.md"), RAW_RULES);
  put(repo, "rules-\uFFFD.md", PLAIN_RULES);
  mkdirSync(rawPath(repo, "docs-\xff"));
  writeFileSync(rawPath(repo, "docs-\xff/REVIEW.md"), RAW_REVIEW);
  symlinkSync(bytes("rules-\xff.md"), join(repo, "AGENTS.md"));
  symlinkSync(bytes("docs-\xff/REVIEW.md"), join(repo, "CLAUDE.md"));
  git(repo, "add", "-A");
  const base = commitBase(repo);
  put(repo, "x.mjs", "export const x = 1;\n");
  commitHead(repo);
  return { root, repo, base, env };
}

type Fixture = {
  readonly name: string;
  readonly make: () => Repo;
  readonly expected: ReadonlyMap<string, string | null>;
  readonly extra: ReadonlyArray<readonly [string, string | null]>;
};

// The deep/ chains are outside every changed folder, so only the code-review read checks them.
const FIXTURES: ReadonlyArray<Fixture> = [
  {
    name: "links",
    make: instructionRepo,
    expected: EXPECTED,
    extra: [
      ["deep/AGENTS.md", "# Deep rules\n"],
      ["deep/CLAUDE.md", "# Deep rules\n"],
    ],
  },
  { name: "path edges", make: edgeRepo, expected: EDGE_EXPECTED, extra: [] },
  {
    name: "folder links",
    make: folderRepo,
    expected: FOLDER_EXPECTED,
    extra: [
      ["docs/REVIEW.md", FOLDER_REVIEW],
      ["lnk/../REVIEW.md", FOLDER_REVIEW],
      ["la/AGENTS.md", null],
      ["mod", null],
      ["docs", null],
    ],
  },
  {
    name: "names that end in a newline",
    make: newlineRepo,
    expected: NEWLINE_EXPECTED,
    extra: [
      ["docs/REVIEW.md", NEWLINE_RULES],
      ["src/REVIEW.md", PLAIN_RULES],
      ["rules.md", PLAIN_RULES],
    ],
  },
];

// Removes the loose object of `spec` from the repository, so that git cannot read it.
function dropObject(repo: string, spec: string): void {
  const oid = git(repo, "rev-parse", spec).trim();
  rmSync(join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
}

const SKILLS_DIR = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "SoT",
  ".omp",
  "plugin",
  "skills",
);

/** The one bash block of the `SKILL.md` of `skill` that contains `marker`. */
function skillSnippet(skill: string, marker: string): string {
  const file = join(SKILLS_DIR, skill, "SKILL.md");
  const blocks = [...readFileSync(file, "utf8").matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(
    ([, code]) => code ?? "",
  );
  const found = blocks.filter((code) => code.includes(marker));
  expect(found, `${file} has one bash block with ${marker}`).toHaveLength(1);
  return found[0] ?? "";
}

/**
 * PATH of `env` with a fixture `docks-kit` first that has none of the plan helpers, as an old CLI: every call prints an
 * error and exits 2. Git and every other command stay on the original PATH.
 */
function helperlessCliEnv(root: string, env: Env): Env {
  const bin = join(root, "helperless-cli");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "docks-kit"),
    "#!/bin/sh\nprintf 'docks-kit: unknown command: %s\\n' \"$*\" >&2\nexit 2\n",
  );
  chmodSync(join(bin, "docks-kit"), 0o755);
  return { PATH: `${bin}${delimiter}${env["PATH"] ?? ""}` };
}

// The block that makes the isolated review repository, after the variables that the first block of phase 6 sets. The
// block computes the merge base of `tip` and the head; with the fixture base as `tip`, that is the base. A failed block
// stops the script with status 3, as it stops the round. The script then writes the private folder `$run` of the
// dispatch attempt to `<scratch>/last-run` (lastRun).
function isolatedPrelude(scratch: string, tip: string, prev = ""): string {
  const isolate = skillSnippet("plan-manager", "objects/info/alternates");
  return `scratch='${scratch}'\ntip='${tip}'\nprev='${prev}'\nhead=$(git rev-parse HEAD)\n${isolate}\n[ $? = 0 ] || exit 3\nprintf '%s' "$run" > '${scratch}/last-run'\n`;
}

/** The private folder `$run` of the last dispatch attempt whose prelude ran with the scratch folder `scratch`. */
function lastRun(scratch: string): string {
  const run = readFileSync(join(scratch, "last-run"), "utf8");
  expect(basename(run)).toMatch(/^code-review-<n>-round-<k>\.\w{6}$/);
  expect(dirname(run)).toBe(scratch);
  expect(lstatSync(run).mode & 0o777, "the attempt folder is private").toBe(0o700);
  return run;
}

// The first two blocks of phase 6, with the branch `trunk` as the default branch and `repo` itself as `origin`. A
// failed block stops the script with status 3. The script then writes `$run` to the review scratch folder
// `.git/docks-review` of `repo` (lastRun) and the base tip to `.git/docks-review/last-tip`.
function roundSetup(repo: string): string {
  git(repo, "config", "remote.origin.url", repo);
  git(repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  const resolve = skillSnippet("plan-manager", "git fetch --porcelain").replaceAll(
    "<default>",
    "trunk",
  );
  const isolate = skillSnippet("plan-manager", "objects/info/alternates");
  return `${resolve}\n[ $? = 0 ] || exit 3\n${isolate}\n[ $? = 0 ] || exit 3\nprintf '%s' "$run" > "$scratch/last-run"\nprintf '%s' "$tip" > "$scratch/last-tip"\n`;
}

// Runs the plan-manager base-instructions block in `repo` for round 1. The block makes a new folder with
// `mktemp -d` in the private folder of the dispatch attempt, which the second block of phase 6 makes.
function buildFolder(
  { root, repo, base, env }: Repo,
  extraEnv: Env = {},
): { readonly result: SpawnSyncReturns<string>; readonly folder: string } {
  const block = skillSnippet("plan-manager", "base-instructions.XXXXXX");
  const scratch = join(repo, ".git", "docks-review");
  mkdirSync(scratch, { recursive: true });
  const instFile = join(root, "inst-path");
  const script = `${isolatedPrelude(scratch, base)}${block}\nstatus=$?\nprintf '%s' "$inst" > '${instFile}'\nexit $status`;
  const result = sh(repo, script, { ...env, ...extraEnv });
  expect(result.status, `the isolated repository: ${result.stderr}`).not.toBe(3);
  const folder = readFileSync(instFile, "utf8");
  expect(basename(folder)).toMatch(/^base-instructions\.\w{6}$/);
  expect(dirname(folder)).toBe(lastRun(scratch));
  return { result, folder };
}

// A manifest path as the block writes it. The fixture names hold no byte that git quotes other than a line break, so
// JSON quoting gives the same text as git's C quoting for them.
const manifestPath = (file: string): string => (file.includes("\n") ? JSON.stringify(file) : file);

// Runs, in one shell after the block that defines review_patch, the plan-manager focus diff block, the delta diff
// block, and the delta diff block again, each in a subshell of its own, for the paths `paths` and round 2, whose
// previous reviewed head is the base. `beforeFocus` runs right before the focus block. `scratchName` names the review
// scratch folder under the fixture root. A patch that was not written reads as undefined.
function buildPatches(
  { root, repo, base, env }: Repo,
  paths: string,
  extraEnv: Env = {},
  scratchName = "patches",
  beforeFocus = "",
): {
  readonly result: SpawnSyncReturns<string>;
  readonly focusStatus: string;
  readonly deltaStatus: string;
  readonly againStatus: string;
  readonly focus: string | undefined;
  readonly delta: string | undefined;
} {
  const define = skillSnippet("plan-manager", "review_patch() {");
  const focusBlock = skillSnippet("plan-manager", "/<lens>.diff").replace("<paths>", paths);
  const deltaBlock = skillSnippet("plan-manager", "/delta.diff");
  const scratch = join(root, scratchName);
  mkdirSync(scratch, { recursive: true });
  const statuses = join(scratch, "statuses");
  const script = [
    `${isolatedPrelude(scratch, base, base)}${define}`,
    beforeFocus,
    `(\n${focusBlock}\n)\nfocus=$?`,
    `(\n${deltaBlock}\n)\ndelta=$?`,
    `(\n${deltaBlock}\n)\nagain=$?`,
    `printf '%s %s %s' "$focus" "$delta" "$again" > '${statuses}'`,
  ].join("\n");
  const result = sh(repo, script, { ...env, ...extraEnv });
  expect(result.status, `the isolated repository: ${result.stderr}`).not.toBe(3);
  const [focusStatus = "", deltaStatus = "", againStatus = ""] = readFileSync(
    statuses,
    "utf8",
  ).split(" ");
  const run = lastRun(scratch);
  const read = (name: string): string | undefined => {
    const file = join(run, `${name}.diff`);
    return existsSync(file) && lstatSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  };
  return {
    result,
    focusStatus,
    deltaStatus,
    againStatus,
    focus: read("<lens>"),
    delta: read("delta"),
  };
}

// Runs the first two blocks of phase 6 in `repo`, with the branch `trunk` at the base, then the block that defines
// review_patch and the full diff block, and returns the full patch.
function buildFullPatch(
  { repo, base, env }: Repo,
  extraEnv: Env = {},
): {
  readonly result: SpawnSyncReturns<string>;
  readonly patch: string;
} {
  git(repo, "branch", "-f", "trunk", base);
  const define = skillSnippet("plan-manager", "review_patch() {");
  const full = skillSnippet("plan-manager", "/full.diff");
  const result = sh(repo, `${roundSetup(repo)}${define}\n${full}`, { ...env, ...extraEnv });
  const scratch = join(repo, ".git", "docks-review");
  if (result.status !== 0) return { result, patch: "" };
  return { result, patch: readFileSync(join(lastRun(scratch), "full.diff"), "utf8") };
}

// Runs `writeSnapshot` in this process with the test-only inputs `inputs` and git in `repo`, and returns its status
// and what it printed on stderr.
function snapshotInProcess(
  repo: string,
  folder: string,
  inputs: SnapshotTestInputs,
  commit = "HEAD",
): { readonly status: number; readonly stderr: string } {
  const printed: Array<string> = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    printed.push(String(chunk));
    return true;
  });
  try {
    const status = Effect.runSync(
      writeSnapshot(commit, folder, { ...inputs, git: { cwd: repo, env: GIT_ENV } }).pipe(
        Effect.provide(
          Layer.mergeAll(
            PlanProcess.layer,
            PlanFiles.layer.pipe(Layer.provide(FileSystem.layerNoop({}))),
          ),
        ),
      ),
    );
    return { status, stderr: printed.join("") };
  } finally {
    stderr.mockRestore();
  }
}

// Runs the plan-manager source snapshot block of `repo` at its HEAD and returns the folder that it made.
function buildSnapshot({ root, repo, base, env }: Repo): {
  readonly result: SpawnSyncReturns<string>;
  readonly folder: string;
} {
  const block = skillSnippet("plan-manager", "source.XXXXXX");
  const scratch = join(repo, ".git", "docks-review");
  mkdirSync(scratch, { recursive: true });
  const srcFile = join(root, "src-path");
  const script = `${isolatedPrelude(scratch, base)}${block}\nstatus=$?\nprintf '%s' "$src" > '${srcFile}'\nexit $status`;
  const result = sh(repo, script, env);
  const folder = readFileSync(srcFile, "utf8");
  expect(dirname(dirname(folder)), "the snapshot is in the attempt folder").toBe(lastRun(scratch));
  return { result, folder };
}

// Writes `text` as a blob of `repo` and makes it replace the object `oid`, as a local `git replace` does.
function replaceBlob(repo: string, oid: string, text: string): void {
  const written = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo,
    env: GIT_ENV,
    input: text,
    encoding: "utf8",
  });
  expect(written.status, written.stderr).toBe(0);
  git(repo, "replace", oid, written.stdout.trim());
  expect(git(repo, "cat-file", "blob", oid), "the replacement is active").toBe(text);
}

// The code-review base read of `file` at the fixed point `base`.
function baseRead(base: string, file: string): string {
  const script = skillSnippet("code-review", "git merge-base <fixed-point> HEAD")
    .replace("<fixed-point>", base)
    .replaceAll("<path>", file);
  expect(script, "the snippet names a fixed point and a path").not.toMatch(/<[a-z-]+>/);
  return script;
}

// Each case makes a git command fail: `path` is an instruction file whose read fails. A failed read is not an
// absent file.
type GitFailure = {
  readonly name: string;
  readonly path: string;
  readonly make?: () => Repo;
  readonly drop?: string;
  readonly gitDir?: string;
};

const GIT_FAILURES: ReadonlyArray<GitFailure> = [
  { name: "the target blob of a link is missing", path: "src/AGENTS.md", drop: "docs/rules.md" },
  { name: "the blob of a link is missing", path: "CLAUDE.md", drop: "CLAUDE.md" },
  { name: "a tree on the target path is missing", path: "src/AGENTS.md", drop: "docs" },
  {
    name: "the blob of a folder link is missing",
    make: folderRepo,
    path: "CLAUDE.md",
    drop: "docs",
  },
  { name: "GIT_DIR is not a repository", path: "AGENTS.md", gitDir: "not-a-repo" },
];

function failingRepo(failure: GitFailure): Repo & { readonly failureEnv: Env } {
  const fixture = (failure.make ?? instructionRepo)();
  if (failure.drop !== undefined) dropObject(fixture.repo, `${fixture.base}:${failure.drop}`);
  const failureEnv: Env =
    failure.gitDir === undefined ? {} : { GIT_DIR: join(fixture.root, failure.gitDir) };
  return { ...fixture, failureEnv };
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("base instructions", () => {
  // One case per fixture keeps the spawns of each case near one fixture (see spawnTimeout.ts).
  it.for(FIXTURES)(
    "the plan-manager base-instructions block copies the target text of each symlink: $name",
    { timeout: SPAWN_TIMEOUT_MS },
    (fixture, context) => {
      context.skip(!REVIEW_GIT, REVIEW_GIT_SKIP);
      const { result, folder } = buildFolder(fixture.make());
      expect(result.status, `${fixture.name}: ${result.stderr}`).toBe(0);
      const manifest = [...fixture.expected]
        .map(([file, text]) => `${text === null ? "absent" : "copied"} ${manifestPath(file)}\n`)
        .join("");
      expect(manifest.split("\n").length - 1, "one line per path").toBe(fixture.expected.size);
      expect(readFileSync(join(folder, "MANIFEST"), "utf8"), fixture.name).toBe(manifest);
      for (const [file, text] of fixture.expected) {
        const copy = join(folder, ...file.split("/"));
        if (text === null) expect(existsSync(copy), `${file} is not copied`).toBe(false);
        else {
          expect(lstatSync(copy).isFile(), `${file} is a regular file`).toBe(true);
          expect(readFileSync(copy, "utf8"), `${file} holds the base text of its target`).toBe(
            text,
          );
        }
      }
    },
  );

  // A retry of a round runs the block again: it makes a new folder and keeps the folder of the earlier run. Before the
  // retry, active `git replace` objects, diff and attribute settings of the checkout, a dirty .gitattributes, and git
  // settings in the caller's environment arrive. Each of them alone makes plain git show a source file as binary, but the
  // blocks run in the isolated review repository, so none of them changes a round input.
  it(
    "two runs of the plan-manager block in one fixture keep two folders with a MANIFEST each",
    (context) => {
      context.skip(!REVIEW_GIT, REVIEW_GIT_SKIP);
      const fixture = instructionRepo();
      const { root, repo, base } = fixture;
      const first = buildFolder(fixture);
      expect(first.result.status, first.result.stderr).toBe(0);
      const manifest = readFileSync(join(first.folder, "MANIFEST"), "utf8");
      expect(manifest).toMatch(/^copied AGENTS\.md$/m);
      expect(manifest, "quote-path quotes a folder with a line break").toContain(
        'absent "src/x\\ny/AGENTS.md"\n',
      );
      expect(manifest, "no working-tree folder enters the manifest").not.toMatch(
        /^(?:copied|absent) (?:dirty|untracked)\//m,
      );
      replaceBlob(repo, git(repo, "rev-parse", `${base}:AGENTS.md`).trim(), "# Replaced rules\n");
      replaceBlob(
        repo,
        git(repo, "rev-parse", "HEAD:src/lib/b.mjs").trim(),
        "export const b = 2;\n",
      );
      git(repo, "config", "diff.external", "true");
      git(repo, "config", "diff.ignoreSubmodules", "all");
      git(repo, "config", "diff.submodule", "log");
      const binaryRules = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repo,
        env: GIT_ENV,
        input: "*.mjs binary\n",
        encoding: "utf8",
      });
      expect(binaryRules.status, binaryRules.stderr).toBe(0);
      const binaryTree = spawnSync("git", ["mktree"], {
        cwd: repo,
        env: GIT_ENV,
        input: `100644 blob ${binaryRules.stdout.trim()}\t.gitattributes\n`,
        encoding: "utf8",
      });
      expect(binaryTree.status, binaryTree.stderr).toBe(0);
      const infoAttributes = join(repo, ".git", "info", "attributes");
      mkdirSync(dirname(infoAttributes), { recursive: true });
      put(root, "attributes", "*.mjs binary\n");
      // The caller's environment sets diff.default.binary as `git -c` would.
      const callerEnv: Env = {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "diff.default.binary",
        GIT_CONFIG_VALUE_0: "true",
      };
      const settings: ReadonlyArray<{
        readonly name: string;
        readonly apply: () => void;
        readonly env?: Env;
      }> = [
        {
          name: "diff.default.binary",
          apply: () => git(repo, "config", "diff.default.binary", "true"),
        },
        // The committed attribute `src/lib/*.mjs diff=mjs` selects this driver.
        { name: "diff.mjs.binary", apply: () => git(repo, "config", "diff.mjs.binary", "true") },
        {
          name: "attr.tree",
          apply: () => git(repo, "config", "attr.tree", binaryTree.stdout.trim()),
        },
        { name: "info/attributes", apply: () => writeFileSync(infoAttributes, "*.mjs binary\n") },
        {
          name: "core.attributesFile",
          apply: () => git(repo, "config", "core.attributesFile", join(root, "attributes")),
        },
        {
          name: "a dirty .gitattributes",
          apply: () => put(repo, ".gitattributes", "*.mjs binary\n"),
        },
        { name: "GIT_CONFIG_COUNT", apply: () => undefined, env: callerEnv },
      ];
      // The control diff runs each setting alone, with a git feature that git 2.45 has.
      const control = (env: Env): string =>
        sh(
          repo,
          `git diff --no-ext-diff --no-textconv ${base} HEAD -- src/a.mjs src/lib/b.mjs`,
          env,
        ).stdout;
      const plainControl = control({});
      expect(plainControl, "the control shows text without the settings").toContain(
        "+export const a = 3;\n",
      );
      expect(plainControl).not.toContain("Binary files");
      for (const setting of settings) {
        const before = git(repo, "config", "--list", "--local");
        setting.apply();
        expect(control(setting.env ?? {}), `${setting.name} alone`).toContain("Binary files");
        for (const line of git(repo, "config", "--list", "--local").split("\n"))
          if (line !== "" && !before.split("\n").includes(line))
            git(repo, "config", "--unset", line.slice(0, line.indexOf("=")));
        writeFileSync(infoAttributes, "");
        git(repo, "checkout", "--", ".gitattributes");
      }
      for (const setting of settings) setting.apply();
      // A .env file of the checkout sets GIT_TRACE. Bun reads it when a helper starts in the checkout, as the control
      // call shows, but every helper of the blocks starts in a private empty folder.
      const trace = join(root, "git-trace");
      put(repo, ".env", `GIT_TRACE=${trace}\n`);
      const leaked = sh(repo, `docks-kit plan base-blob '${base}' AGENTS.md`, fixture.env);
      expect(leaked.status, leaked.stderr).toBe(0);
      expect(existsSync(trace), "the control call reads the .env file and traces git").toBe(true);
      rmSync(trace);
      // The path list keeps sub/mod, the copy keeps the base text, and each patch holds the committed text, the removed
      // line, and the new submodule commit. The committed attribute marks flags.dat binary, but each patch shows both
      // sides of its change as text.
      const second = buildFolder(fixture, callerEnv);
      expect(second.result.status, second.result.stderr).toBe(0);
      expect(second.folder).not.toBe(first.folder);
      expect(readFileSync(join(second.folder, "MANIFEST"), "utf8")).toBe(manifest);
      expect(readFileSync(join(second.folder, "AGENTS.md"), "utf8")).toBe(
        "# Root rules at the base\n",
      );
      // The focus paths hold the name `:(exclude)src/a.mjs`; git reads it as a literal path, not as pathspec magic.
      // git 2.43 to 2.45 read the attributes of a bare repository from HEAD; `attr.tree` in the isolated repository
      // does the same on any git, and only the empty attribute source of `in_review_repo` keeps it out.
      const patches = buildPatches(
        fixture,
        "':(exclude)src/a.mjs' src/lib/b.mjs src/a.mjs sub/mod flags.dat",
        callerEnv,
        "patches",
        'git --git-dir="$run/repo" config attr.tree HEAD',
      );
      expect(patches.focusStatus, patches.result.stderr).toBe("0");
      expect(patches.deltaStatus, patches.result.stderr).toBe("0");
      // A patch of the attempt folder is written once: a second write of it fails and keeps the first.
      expect(patches.againStatus, "the second delta write fails").not.toBe("0");
      expect(patches.result.stderr).toContain("code review: the delta diff failed\n");
      // A failed focus write fails its own block, and the delta block that follows cannot hide it.
      const broken = buildPatches(
        fixture,
        "src/a.mjs",
        {},
        "broken-patches",
        'mkdir "$run/<lens>.diff"',
      );
      expect(broken.focusStatus, "the focus block fails").not.toBe("0");
      expect(broken.result.stderr).toContain("code review: the <lens> focus diff failed\n");
      expect(broken.deltaStatus, broken.result.stderr).toBe("0");
      expect(broken.delta).toContain("-export const a = 1;\n+export const a = 3;\n");
      const full = buildFullPatch(fixture, callerEnv);
      expect(full.result.status, full.result.stderr).toBe(0);
      // No attribute of the candidate reaches git: flags.dat, which the committed attributes mark binary, shows its
      // text lines, and the binary blob bin.dat shows as a base85 patch, so every patch is UTF-8 text without a NUL.
      for (const patch of [patches.focus, patches.delta, full.patch]) {
        expect(patch).toContain("+export const b = 1;\n");
        expect(patch).toContain("-export const a = 1;\n+export const a = 3;\n");
        expect(patch).toContain(`+Subproject commit ${"2".repeat(40)}\n`);
        expect(patch).toContain("diff --git a/:(exclude)src/a.mjs b/:(exclude)src/a.mjs\n");
        expect(patch).toMatch(
          /^diff --git a\/flags\.dat b\/flags\.dat\n(?:.+\n){1,4}-off\n\+on\n/m,
        );
        expect(patch).not.toContain("Binary files");
        expect(patch, "no NUL").not.toContain("\0");
        expect(patch, "valid UTF-8").not.toContain("\uFFFD");
      }
      for (const patch of [patches.delta, full.patch])
        expect(patch).toMatch(
          /^diff --git a\/bin\.dat b\/bin\.dat\n(?:.+\n){1,3}GIT binary patch\n/m,
        );
      // review_size sums only the numstat records: count.txt, whose lines 100 and 1 are numbers, counts 2, as does the
      // text file flags.dat. review_binary finds the binary file bin.dat, so a repair that changes only bin.dat, which
      // counts 0 lines, still gets no delta round; flags.dat and count.txt hold no binary file.
      const sizeScratch = join(root, "sizes");
      mkdirSync(sizeScratch);
      const sizes = sh(
        repo,
        `${isolatedPrelude(sizeScratch, base)}${skillSnippet("plan-manager", "review_size() (")}\nfor file in count.txt flags.dat bin.dat; do printf '%s ' "$(review_size "$base" "$head" -- "$file")"; done\nreview_binary "$base" "$head" -- bin.dat; printf '%s ' "$?"\nreview_binary "$base" "$head" -- flags.dat count.txt; printf '%s' "$?"`,
        fixture.env,
      );
      expect(sizes.status, sizes.stderr).toBe(0);
      expect(sizes.stdout).toBe("2 2 0 0 1");
      // The third block writes the plan export and the trusted comment of the previous round into the attempt folder,
      // each from the private empty folder with only the verified target in the environment. A fixture docks-kit and a
      // fixture gh record that folder and their environment.
      const inputBin = join(root, "input-cli");
      mkdirSync(inputBin);
      const comment = join(root, "comment.md");
      writeFileSync(
        join(inputBin, "docks-kit"),
        `#!/bin/sh\npwd > '${root}/export-pwd'\nenv > '${root}/export-env'\n[ "$1 $2 $3 $4" = "plan export 7 --out" ] && [ ! -e '${root}/export-fails' ] || exit 1\nset -C\nprintf '# Plan 7\\n' > "$5" && printf '%s\\n' "$5"\n`,
      );
      writeFileSync(
        join(inputBin, "gh"),
        `#!/bin/sh\nenv > '${root}/gh-env'\n[ "$1 $2 $3" = "api repos/o/r/issues/comments/99 --jq" ] || exit 1\ncase $4 in *'.user.login == "me"'*) cat '${comment}' ;; *) exit 1 ;; esac\n`,
      );
      chmodSync(join(inputBin, "docks-kit"), 0o755);
      chmodSync(join(inputBin, "gh"), 0o755);
      const inputsBlock = (id: string): string =>
        skillSnippet("plan-manager", "docks-kit plan export <n>")
          .replaceAll("<verified host>", "github.com")
          .replaceAll("<owner>", "o")
          .replaceAll("<repo>", "r")
          .replaceAll("<login>", "me")
          .replaceAll("<id>", id)
          .replaceAll("<k-1>", "2")
          .replaceAll("<n>", "7");
      const inputEnv = {
        PATH: `${inputBin}${delimiter}${fixture.env["PATH"] ?? ""}`,
        INPUT_CANARY: "1",
      };
      const inputs = (name: string, id: string, body: string) => {
        writeFileSync(comment, body);
        const scratch = join(root, name);
        mkdirSync(scratch);
        const result = sh(
          repo,
          `${isolatedPrelude(scratch, base)}${inputsBlock(id)}\nstatus=$?\nprintf '%s' "$prev" > '${scratch}/prev'\nexit $status`,
          inputEnv,
        );
        return { result, run: lastRun(scratch), prev: readFileSync(join(scratch, "prev"), "utf8") };
      };
      const blocks = `#### code-review: fixes-required\n- finding\n\nReviewed head: ${base} base tip ${base}\n`;
      const roundTwo = inputs(
        "inputs",
        "99",
        `${blocks}\n#### Manager response to round 1\n- Repaired: x\n`,
      );
      expect(roundTwo.result.status, roundTwo.result.stderr).toBe(0);
      expect(roundTwo.prev, "$prev is the head of the Reviewed head: line").toBe(base);
      expect(readdirSync(roundTwo.run).sort()).toEqual([
        "code-review-7-round-2.comment",
        "code-review-7-round-2.md",
        "empty",
        "plan-7.md",
        "repo",
      ]);
      expect(readFileSync(join(roundTwo.run, "plan-7.md"), "utf8")).toBe("# Plan 7\n");
      expect(
        readFileSync(join(roundTwo.run, "code-review-7-round-2.md"), "utf8"),
        "the review blocks without the manager response",
      ).toBe(`${blocks}\n`);
      expect(readFileSync(join(root, "export-pwd"), "utf8")).toBe(
        `${join(roundTwo.run, "empty")}\n`,
      );
      for (const file of ["export-env", "gh-env"]) {
        const lines = readFileSync(join(root, file), "utf8").split("\n");
        expect(lines, file).toContain("GH_REPO=github.com/o/r");
        expect(lines, file).toContain("GH_HOST=github.com");
        expect(
          lines.some((line) => line.startsWith("INPUT_CANARY=")),
          `${file}: no variable of the caller`,
        ).toBe(false);
      }
      // Round 1 has no previous comment: the block writes only the export, and $prev stays empty.
      const roundOne = inputs("inputs-1", "", blocks);
      expect(roundOne.result.status, roundOne.result.stderr).toBe(0);
      expect(roundOne.prev).toBe("");
      expect(readdirSync(roundOne.run).sort()).toEqual(["empty", "plan-7.md", "repo"]);
      // A comment without one Reviewed head: line, and a failed export, stop the block with $prev empty.
      for (const [name, id, body] of [
        ["no-head", "99", "#### code-review: pass\n"],
        ["two-heads", "99", `${blocks}${blocks}`],
        ["no-export", "", blocks],
      ] as const) {
        if (name === "no-export") writeFileSync(join(root, "export-fails"), "");
        const refused = inputs(name, id, body);
        expect(refused.result.status, `${name}: the block fails`).not.toBe(0);
        expect(refused.result.stderr, name).toContain(
          "code review: the plan export or the trusted comment of round 2 cannot be written\n",
        );
        expect(refused.prev, `${name}: $prev`).toBe("");
      }
      const snapshot = buildSnapshot(fixture);
      expect(snapshot.result.status, snapshot.result.stderr).toBe(0);
      expect(existsSync(trace), "no helper of the blocks reads the .env file").toBe(false);
      rmSync(join(repo, ".env"));
      const tree = join(snapshot.folder, "tree");
      expect(readFileSync(join(tree, "src/lib/b.mjs"), "utf8")).toBe("export const b = 1;\n");
      expect(
        readFileSync(join(tree, "bin.dat")).equals(BINARY_BLOB),
        "the blob byte for byte",
      ).toBe(true);
      expect(readFileSync(join(tree, "CLAUDE.md"), "utf8"), "a link holds its target").toBe(
        "AGENTS.md",
      );
      expect(lstatSync(join(tree, "CLAUDE.md")).isFile()).toBe(true);
      expect(lstatSync(join(tree, "src/run.sh")).mode & 0o333, "read-only, not executable").toBe(0);
      const lines = readFileSync(join(snapshot.folder, "MANIFEST"), "utf8").split("\n");
      for (const line of [
        "100644 file src/lib/b.mjs",
        "100644 file bin.dat",
        "120000 link CLAUDE.md",
        "100755 file src/run.sh",
        '100644 file "src/x\\ny/z.mjs"',
        "160000 gitlink sub/mod",
      ])
        expect(lines, line).toContain(line);
      // The helpers ignore replacement objects also without GIT_NO_REPLACE_OBJECTS: a replaced root tree of the base
      // and a replaced head blob change neither the blob that base-blob names nor the file that source-snapshot writes.
      const baseAgents = git(repo, "rev-parse", `${base}:AGENTS.md`).trim();
      const baseTree = git(repo, "rev-parse", `${base}^{tree}`).trim();
      git(repo, "replace", baseTree, git(repo, "rev-parse", "HEAD^{tree}").trim());
      const direct = join(fixture.root, "direct");
      const helpers = sh(
        repo,
        `docks-kit plan base-blob '${base}' AGENTS.md && docks-kit plan source-snapshot "$(git rev-parse HEAD)" '${direct}'`,
        fixture.env,
      );
      expect(helpers.status, helpers.stderr).toBe(0);
      expect(helpers.stdout).toBe(`${baseAgents}\n`);
      expect(readFileSync(join(direct, "tree", "src/lib/b.mjs"), "utf8")).toBe(
        "export const b = 1;\n",
      );
      // A snapshot never reuses a folder: a second call refuses the existing path and leaves its MANIFEST as it was.
      const kept = readFileSync(join(direct, "MANIFEST"), "utf8");
      const again = sh(repo, `docks-kit plan source-snapshot HEAD '${direct}'`, fixture.env);
      expect(again.status).toBe(2);
      expect(readFileSync(join(direct, "MANIFEST"), "utf8")).toBe(kept);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each(FIXTURES)(
    "the code-review base read prints the target text of a symlink and exits 1 for a bad link: $name",
    (fixture) => {
      const { repo, base, env } = fixture.make();
      for (const [file, text] of [...fixture.expected, ...fixture.extra]) {
        const result = sh(repo, baseRead(base, file), env);
        expect(result.status, `${fixture.name} ${file}: ${result.stderr}`).toBe(
          text === null ? 1 : 0,
        );
        expect(result.stdout, `${fixture.name} ${file} gives the base text of its target`).toBe(
          text ?? "",
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a git failure or a refused input stops the plan-manager blocks and the snapshot helper with an error and no MANIFEST",
    (context) => {
      context.skip(!REVIEW_GIT, REVIEW_GIT_SKIP);
      // A caller's GIT_DIR cannot reach the isolated repository, so only the missing objects apply here.
      for (const failure of GIT_FAILURES.filter(({ gitDir }) => gitDir === undefined)) {
        const fixture = failingRepo(failure);
        const { result, folder } = buildFolder(fixture, fixture.failureEnv);
        expect(result.status, `${failure.name}: the block fails`).not.toBe(0);
        expect(result.stderr, `${failure.name}: stderr`).toMatch(
          /base instructions: a read failed/,
        );
        expect(existsSync(join(folder, "MANIFEST")), `${failure.name}: no MANIFEST`).toBe(false);
      }
      // Each refusal of the isolated-repository block and of the snapshot helper, in a repository with a 10-byte and a
      // 2-byte file. A refusal before the first write leaves no snapshot folder; the tree check leaves one without
      // MANIFEST.
      const { root, repo, env } = newRepo();
      put(repo, "big.txt", "0123456789");
      put(repo, "small.txt", "ab");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "two files");
      const snapshot = (name: string, commit = "HEAD", extraEnv: Env = {}) => {
        const folder = join(root, name);
        const result = sh(repo, `docks-kit plan source-snapshot '${commit}' '${folder}'`, {
          ...env,
          ...extraEnv,
        });
        return { folder, result };
      };
      const isolate = (name: string, extraEnv: Env): SpawnSyncReturns<string> => {
        const scratch = join(root, name);
        mkdirSync(scratch);
        return sh(repo, isolatedPrelude(scratch, "HEAD"), { ...env, ...extraEnv });
      };
      const isolated = isolate("isolated", {});
      expect(isolated.status, `a supported git sets up the repository: ${isolated.stderr}`).toBe(0);
      // The isolated repository takes the object format of the checkout, so a SHA-256 checkout works too.
      const sha256 = join(root, "sha256");
      mkdirSync(sha256);
      git(sha256, "init", "-q", "--object-format=sha256");
      put(sha256, "a.txt", "a\n");
      git(sha256, "add", "-A");
      git(sha256, "commit", "-q", "-m", "sha256");
      const sha256Scratch = join(root, "sha256-scratch");
      mkdirSync(sha256Scratch);
      const isolated256 = sh(sha256, isolatedPrelude(sha256Scratch, "HEAD"), env);
      expect(isolated256.status, `a SHA-256 checkout: ${isolated256.stderr}`).toBe(0);
      const unreadable = isolate("unreadable", { GIT_DIR: join(root, "missing") });
      expect(unreadable.status, "the block refuses an unreadable checkout").toBe(3);
      expect(unreadable.stderr).toMatch(/the isolated review repository cannot be set up/);
      const blob = git(repo, "rev-parse", "HEAD:big.txt").trim();
      const unsafeTree = spawnSync("git", ["mktree"], {
        cwd: repo,
        env: GIT_ENV,
        input: `100644 blob ${blob}\t..\n`,
        encoding: "utf8",
      });
      expect(unsafeTree.status, unsafeTree.stderr).toBe(0);
      const unsafeCommit = git(
        repo,
        "commit-tree",
        unsafeTree.stdout.trim(),
        "-m",
        "dot-dot",
      ).trim();
      const unsafe = snapshot("unsafe", unsafeCommit);
      expect(unsafe.result.status, unsafe.result.stderr).toBe(2);
      expect(unsafe.result.stderr).toMatch(/the tree path \.\. has an empty, `\.`, or `\.\.` part/);
      expect(existsSync(unsafe.folder)).toBe(false);
      // On Windows the helper refuses to run before any write: phase 6 runs in WSL there. The platform reaches the
      // helper as a test-only input.
      const windows = snapshotInProcess(repo, join(root, "windows"), { platform: "win32" });
      expect(windows.status, windows.stderr).toBe(2);
      expect(windows.stderr).toBe(
        "source-snapshot: this command needs a POSIX host; run phase 6 in WSL\n",
      );
      expect(existsSync(join(root, "windows")), "nothing is written on Windows").toBe(false);
      // A patch that is not UTF-8 text without a NUL byte stops the round, and no patch is re-encoded. Git looks for a
      // NUL only in the first 8,000 bytes of a blob, so a file with a NUL after them is text to git, and so is a file
      // with a byte that is not UTF-8 and no NUL. A text change passes.
      const texts = newRepo();
      put(texts.repo, "ok.txt", "a\n");
      git(texts.repo, "add", "-A");
      const textBase = commitBase(texts.repo);
      put(texts.repo, "ok.txt", "b\n");
      writeFileSync(join(texts.repo, "late-nul.txt"), `${"a\n".repeat(4100)}\0\n`);
      writeFileSync(join(texts.repo, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
      commitHead(texts.repo);
      const textScratch = join(texts.root, "texts");
      mkdirSync(textScratch);
      const focusBlock = skillSnippet("plan-manager", "/<lens>.diff");
      const textChecks = sh(
        texts.repo,
        [
          `${isolatedPrelude(textScratch, textBase)}${skillSnippet("plan-manager", "review_patch() {")}`,
          ...["ok", "late-nul", "latin1"].map(
            (name) =>
              `(\n${focusBlock.replace("<paths>", `${name}.txt`).replaceAll("<lens>", name)}\n)\nprintf '%s ' "$?"`,
          ),
        ].join("\n"),
        texts.env,
      );
      expect(textChecks.stdout, textChecks.stderr).toMatch(/^0 [1-9]\d* [1-9]\d* $/);
      const textRun = lastRun(textScratch);
      for (const name of ["late-nul", "latin1"])
        expect(textChecks.stderr).toContain(
          `code review: ${join(textRun, `${name}.diff`)} is not UTF-8 text without a NUL byte; the round stops\n`,
        );
      expect(textChecks.stderr).not.toContain("ok.diff");
      expect(
        readFileSync(join(textRun, "latin1.diff")).includes(Buffer.from([0x66, 0xe9, 0x0a])),
        "the patch keeps its bytes",
      ).toBe(true);
      // The base-instructions block makes each folder once and writes each copy with set -C, so on a volume that
      // folds case, the folder docs or the copy docs/AGENTS.md that is already Docs or Docs/AGENTS.md fails the block.
      // A fixture mkdir stands in for such a volume; without it, the block writes both copies.
      const aliased = aliasRepo();
      const foldingEnv = foldingMkdirEnv(aliased.root, aliased.env);
      for (const [mode, message] of [
        ["fail", /mkdir: cannot create directory '[^']*\/docs': File exists\n/],
        ["link", /\/docs\/AGENTS\.md: cannot overwrite existing file\n/],
      ] as const) {
        const { result, folder } = buildFolder(aliased, { ...foldingEnv, FOLD_MKDIR: mode });
        expect(result.status, `${mode}: the block fails`).not.toBe(0);
        expect(result.stderr, mode).toMatch(message);
        expect(result.stderr, mode).toContain("base instructions: a read failed");
        expect(existsSync(join(folder, "MANIFEST")), `${mode}: no MANIFEST`).toBe(false);
        if (mode === "link")
          expect(
            readFileSync(join(folder, "Docs", "AGENTS.md"), "utf8"),
            "the first copy stays",
          ).toBe("# Upper rules\n");
      }
      const apart = buildFolder(aliased);
      expect(apart.result.status, apart.result.stderr).toBe(0);
      expect(readFileSync(join(apart.folder, "docs", "AGENTS.md"), "utf8")).toBe("# Lower rules\n");
      // The blob limit, the batch size, and a merged name reach the helper only through test-only inputs in this
      // process; no environment variable reaches them.
      const oversized = snapshotInProcess(repo, join(root, "oversized"), { blobLimit: 9 });
      expect(oversized.status, oversized.stderr).toBe(2);
      expect(oversized.stderr).toMatch(/the blob of big\.txt has 10 bytes, more than the 9 bytes/);
      expect(existsSync(join(root, "oversized"))).toBe(false);
      const merged = snapshotInProcess(repo, join(root, "merged"), { extraFile: "extra" });
      expect(merged.status, merged.stderr).toBe(2);
      expect(merged.stderr).toMatch(/the written tree does not match the commit; it holds extra/);
      expect(existsSync(join(root, "merged", "MANIFEST"))).toBe(false);
      // A file that exists before the blobs, as a second name on a volume that folds case or normalizes names, fails
      // the exclusive write of that tree path, and the snapshot has no MANIFEST.
      const occupied = snapshotInProcess(repo, join(root, "occupied"), { extraFile: "small.txt" });
      expect(occupied.status, occupied.stderr).toBe(2);
      expect(occupied.stderr).toMatch(/^source-snapshot: EEXIST\b[^\n]*small\.txt/);
      expect(existsSync(join(root, "occupied", "MANIFEST"))).toBe(false);
      // A blob above the batch size gets a batch of its own and is written byte for byte.
      const batched = snapshotInProcess(repo, join(root, "batched"), { batchBytes: 4 });
      expect(batched.status, batched.stderr).toBe(0);
      expect(readFileSync(join(root, "batched", "tree", "big.txt"), "utf8")).toBe("0123456789");
      expect(readFileSync(join(root, "batched", "tree", "small.txt"), "utf8")).toBe("ab");
      const plain = snapshot("plain");
      expect(plain.result.status, plain.result.stderr).toBe(0);
      expect(readFileSync(join(plain.folder, "MANIFEST"), "utf8")).toBe(
        "100644 file big.txt\n100644 file small.txt\n",
      );
      // A missing blob fails the helper, and no call contacts the remote, whose upload-pack would leave a marker. In a
      // partial clone, the helper refuses before it lists the tree.
      const marker = join(root, "contacted");
      const uploadPack = join(root, "upload-pack");
      writeFileSync(uploadPack, `#!/bin/sh\n: > '${marker}'\nexec git upload-pack "$@"\n`);
      chmodSync(uploadPack, 0o755);
      git(repo, "config", "remote.origin.url", repo);
      git(repo, "config", "remote.origin.uploadpack", uploadPack);
      dropObject(repo, "HEAD:small.txt");
      const missingBlob = snapshot("missing-blob");
      expect(missingBlob.result.status, missingBlob.result.stderr).toBe(2);
      expect(missingBlob.result.stderr).toMatch(
        /source-snapshot: git cat-file cannot read the blob/,
      );
      expect(existsSync(join(missingBlob.folder, "MANIFEST"))).toBe(false);
      // Each partial-clone indicator alone gives the refusal: a promisor remote, a partial clone filter, then
      // extensions.partialClone.
      // A GIT_CONFIG file without the setting does not hide it: the probes read the configuration that the object
      // reads use.
      const otherConfig = join(root, "other-config");
      writeFileSync(otherConfig, "");
      for (const [name, key, value] of [
        ["promisor", "remote.origin.promisor", "true"],
        ["filter", "remote.origin.partialCloneFilter", "blob:none"],
        ["extension", "extensions.partialClone", "origin"],
      ] as const) {
        git(repo, "config", key, value);
        const partial = snapshot(`partial-${name}`, "HEAD", { GIT_CONFIG: otherConfig });
        expect(partial.result.status, `${name}: ${partial.result.stderr}`).toBe(2);
        expect(partial.result.stderr).toBe(
          "source-snapshot: this repository is a partial clone, which can fetch missing objects on demand; use a full clone\n",
        );
        expect(existsSync(partial.folder)).toBe(false);
        git(repo, "config", "--unset", key);
      }
      expect(existsSync(marker), "no call contacts the remote").toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A graft of the checkout makes the head a child of the default-branch tip, which the branch never merged. The
  // checkout then reports the tip as an ancestor, but the isolated repository reads no graft and refuses. Only this
  // case depends on a git that still reads info/grafts.
  it(
    "a graft of the checkout cannot make the isolated ancestry check pass",
    (context) => {
      context.skip(!REVIEW_GIT, REVIEW_GIT_SKIP);
      const { repo: graft, env } = newRepo();
      put(graft, "a.txt", "base\n");
      git(graft, "add", "-A");
      git(graft, "commit", "-q", "-m", "base");
      put(graft, "a.txt", "trunk\n");
      git(graft, "commit", "-q", "-am", "trunk");
      const graftTip = git(graft, "rev-parse", "HEAD").trim();
      git(graft, "branch", "trunk");
      git(graft, "checkout", "-q", "-b", "feature", "HEAD~1");
      put(graft, "b.txt", "feature\n");
      git(graft, "add", "-A");
      git(graft, "commit", "-q", "-m", "feature");
      const graftHead = git(graft, "rev-parse", "HEAD").trim();
      writeFileSync(join(graft, ".git", "info", "grafts"), `${graftHead} ${graftTip}\n`);
      const grafted = sh(
        graft,
        `GIT_NO_REPLACE_OBJECTS=1 git merge-base --is-ancestor ${graftTip} HEAD`,
        env,
      );
      // Exit 1 means that git ran and reads no info/grafts file; any other failure fails the test.
      if (grafted.status !== 0) expect(grafted.status, grafted.stderr).toBe(1);
      context.skip(grafted.status === 1, "this git reads no info/grafts file");
      const graftRound = sh(graft, roundSetup(graft), env);
      expect(graftRound.status, "the isolated repository refuses the grafted head").toBe(3);
      expect(graftRound.stderr).toContain(
        "code review: the reviewed head does not hold the base tip; update the branch from the default branch\n",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a git failure gives the code-review base read a status other than 0 and 1",
    () => {
      for (const failure of GIT_FAILURES) {
        const { repo, base, env, failureEnv } = failingRepo(failure);
        const result = sh(repo, baseRead(base, failure.path), { ...env, ...failureEnv });
        expect([0, 1], `${failure.name}: status ${result.status}`).not.toContain(result.status);
        expect(result.stdout, `${failure.name}: no text`).toBe("");
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  // A helper that cannot start is a failure, not an absent file. A git whose version the probe cannot read, or one
  // older than 2.45, stops the isolated-repository block and the snapshot helper before they read an object; those
  // cases run with any git, through a git shim of the fixture.
  it(
    "a missing base-blob helper or an old git stops the reads, the isolated-repository block, and the snapshot helper",
    (context) => {
      const fixture = instructionRepo();
      const missing = helperlessCliEnv(fixture.root, fixture.env);
      const read = sh(fixture.repo, baseRead(fixture.base, "AGENTS.md"), {
        ...fixture.env,
        ...missing,
      });
      expect([0, 1], `status ${read.status}`).not.toContain(read.status);
      expect(read.stdout).toBe("");
      // The first block of phase 6 checks the git version before any other git command: it makes no review folder
      // and fetches nothing.
      const firstBlock = roundSetup(fixture.repo);
      for (const [name, answer, reported] of [
        ["unversioned", "exit 1", "no version"],
        ["old", "echo 'git version 2.44.0'; exit 0", "git version 2.44.0"],
      ] as const) {
        const shim = { ...fixture.env, ...gitShimEnv(fixture.root, name, answer, fixture.env) };
        const block = sh(fixture.repo, firstBlock, shim);
        expect(block.status, `${name}: the block refuses`).toBe(3);
        expect(block.stderr).toBe(
          `code review: the isolated review repository needs git 2.45 or later; this git reports ${reported}\n`,
        );
        expect(existsSync(join(fixture.repo, ".git", "docks-review"))).toBe(false);
        expect(existsSync(join(fixture.repo, ".git", "FETCH_HEAD"))).toBe(false);
        const folder = join(fixture.root, `${name}-snapshot`);
        const helper = sh(fixture.repo, `docks-kit plan source-snapshot HEAD '${folder}'`, shim);
        expect(helper.status, `${name}: the helper refuses`).toBe(2);
        expect(helper.stderr).toBe(
          `source-snapshot: this command needs git 2.45 or later; this git reports ${reported}\n`,
        );
        expect(existsSync(folder)).toBe(false);
      }
      context.skip(!REVIEW_GIT, REVIEW_GIT_SKIP);
      // A docks-kit without the review helpers stops the first block before the fetch.
      const noHelpers = sh(fixture.repo, firstBlock, { ...fixture.env, ...missing });
      expect(noHelpers.status, "the block refuses a docks-kit without the helpers").toBe(3);
      expect(noHelpers.stderr).toContain(
        "code review: this docks-kit has no plan source-snapshot, quote-path, or export --out; install docks-kit 0.33.10 or later\n",
      );
      expect(existsSync(join(fixture.repo, ".git", "FETCH_HEAD"))).toBe(false);
      // A failed fetch stops the first block, also when an earlier fetch left a base tip that still resolves.
      git(fixture.repo, "branch", "-f", "trunk", fixture.base);
      // The block runs under pipefail too: the helper probe expects the usage status 2 of source-snapshot.
      const fetched = sh(fixture.repo, `set -o pipefail\n${firstBlock}`, fixture.env);
      expect(fetched.status, fetched.stderr).toBe(0);
      // The base tip comes from the fetch itself: a refspec that maps the default branch to another tracking ref and a
      // stale origin/trunk do not change it.
      git(fixture.repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/elsewhere/*");
      git(fixture.repo, "update-ref", "refs/remotes/origin/trunk", "HEAD");
      const mapped = sh(fixture.repo, firstBlock, fixture.env);
      expect(mapped.status, mapped.stderr).toBe(0);
      expect(readFileSync(join(fixture.repo, ".git", "docks-review", "last-tip"), "utf8")).toBe(
        fixture.base,
      );
      git(fixture.repo, "config", "remote.origin.url", join(fixture.root, "missing-remote"));
      const unfetched = sh(fixture.repo, firstBlock, fixture.env);
      expect(unfetched.status, "the block refuses a failed fetch").toBe(3);
      expect(unfetched.stderr).toContain(
        "code review: the fetch or a read of the checkout failed\n",
      );
      const { result, folder } = buildFolder(fixture, missing);
      expect(result.status, "the block fails").not.toBe(0);
      expect(result.stderr).toMatch(/base instructions: a read failed/);
      expect(existsSync(join(folder, "MANIFEST")), "no MANIFEST").toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "both reads follow a link whose target name is not UTF-8 to the file of those bytes",
    (context) => {
      const fixture = rawRepo();
      context.skip(fixture === undefined, NON_UTF8_SKIP);
      if (fixture === undefined) return;
      for (const [file, text] of RAW_EXPECTED) {
        const read = sh(fixture.repo, baseRead(fixture.base, file), fixture.env);
        expect(read.status, `${file}: ${read.stderr}`).toBe(text === null ? 1 : 0);
        expect(read.stdout, `${file} gives the base text of its target`).toBe(text ?? "");
      }
      context.skip(!REVIEW_GIT, REVIEW_GIT_SKIP);
      const { result, folder } = buildFolder(fixture);
      expect(result.status, result.stderr).toBe(0);
      const manifest = [...RAW_EXPECTED]
        .map(([file, text]) => `${text === null ? "absent" : "copied"} ${manifestPath(file)}\n`)
        .join("");
      expect(readFileSync(join(folder, "MANIFEST"), "utf8")).toBe(manifest);
      for (const [file, text] of RAW_EXPECTED)
        if (text !== null)
          expect(readFileSync(join(folder, file), "utf8"), `${file} in the folder`).toBe(text);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The helper reads its arguments as bytes, so a byte that is not UTF-8 and a literal U+FFFD name different files.
  it(
    "a path argument that is not UTF-8 gives base-blob the blob of the file of those bytes",
    (context) => {
      const fixture = rawRepo();
      context.skip(fixture === undefined, NON_UTF8_SKIP);
      if (fixture === undefined) return;
      for (const [argument, text] of [
        ["rules-\\377.md", RAW_RULES],
        ["docs-\\377/REVIEW.md", RAW_REVIEW],
        ["rules-\uFFFD.md", PLAIN_RULES],
      ] as const) {
        const result = sh(
          fixture.repo,
          `docks-kit plan base-blob '${fixture.base}' "$(printf '${argument}')"`,
          fixture.env,
        );
        expect(result.status, `${argument}: ${result.stderr}`).toBe(0);
        expect(result.stdout, argument).toBe(`${blobOf(text)}\n`);
      }
      // A branch name that is not UTF-8 reaches git on stdin; a name that is no object fails with status 2.
      writeFileSync(rawPath(fixture.repo, ".git/refs/heads/b-\xff"), `${fixture.base}\n`);
      const branch = sh(
        fixture.repo,
        `docks-kit plan base-blob "$(printf 'b-\\377')" AGENTS.md`,
        fixture.env,
      );
      expect(branch.status, branch.stderr).toBe(0);
      expect(branch.stdout).toBe(`${blobOf(RAW_RULES)}\n`);
      const missing = spawnSync(
        "bash",
        ["-c", `docks-kit plan base-blob "$(printf 'n-\\377')" AGENTS.md`],
        { cwd: fixture.repo, env: { ...GIT_ENV, ...fixture.env } },
      );
      expect(missing.status, missing.stderr.toString("utf8")).toBe(2);
      expect(missing.stdout.toString("latin1")).toBe("");
      expect(missing.stderr.toString("latin1")).toBe("base-blob: n-\xff^{tree} missing\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a path with a literal U+FFFD is read as any other path",
    () => {
      const { repo, env } = newRepo();
      put(repo, "rules-\uFFFD.md", PLAIN_RULES);
      put(repo, "u-\uFFFD/REVIEW.md", RAW_REVIEW);
      link(repo, "AGENTS.md", "rules-\uFFFD.md");
      git(repo, "add", "-A");
      const base = commitBase(repo);
      for (const [file, text] of [
        ["rules-\uFFFD.md", PLAIN_RULES],
        ["AGENTS.md", PLAIN_RULES],
        ["u-\uFFFD/REVIEW.md", RAW_REVIEW],
      ] as const) {
        const read = sh(repo, baseRead(base, file), env);
        expect(read.status, `${file}: ${read.stderr}`).toBe(0);
        expect(read.stdout, file).toBe(text);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  // PLAN_CLI_PROC_ROOT (a test hook) names an empty folder, as on a Linux without a mounted /proc. git inherits the
  // working folder itself, so only an argument with a U+FFFD needs bytes that are lost.
  it(
    "without /proc, a U+FFFD argument gives base-blob status 2, and other paths still work",
    (context) => {
      context.skip(!PATHS_ARE_BYTES, UNICODE_PATHS_SKIP);
      const { root, repo, env } = newRepo();
      put(repo, "rules-\uFFFD.md", PLAIN_RULES);
      put(repo, "AGENTS.md", RAW_REVIEW);
      git(repo, "add", "-A");
      const base = commitBase(repo);
      const noProc = join(root, "no-proc");
      mkdirSync(noProc);
      const procEnv = { ...env, PLAN_CLI_PROC_ROOT: noProc };
      const lost = sh(repo, `docks-kit plan base-blob '${base}' 'rules-\uFFFD.md'`, procEnv);
      expect(lost.status, lost.stderr).toBe(2);
      expect(lost.stdout).toBe("");
      expect(lost.stderr).toBe(
        "base-blob: the bytes of an argument cannot be recovered without /proc\n",
      );
      const ascii = sh(repo, `docks-kit plan base-blob '${base}' AGENTS.md`, procEnv);
      expect(ascii.status, ascii.stderr).toBe(0);
      expect(ascii.stdout).toBe(`${blobOf(RAW_REVIEW)}\n`);
      const folder = join(root, "w-\uFFFD");
      mkdirSync(folder);
      git(folder, "init", "-q", "-b", "main");
      put(folder, "AGENTS.md", RAW_REVIEW);
      git(folder, "add", "-A");
      const folderBase = commitBase(folder);
      const inFolder = sh(folder, `docks-kit plan base-blob '${folderBase}' AGENTS.md`, procEnv);
      expect(inFolder.status, inFolder.stderr).toBe(0);
      expect(inFolder.stdout, "a working folder with a U+FFFD").toBe(`${blobOf(RAW_REVIEW)}\n`);
    },
    SPAWN_TIMEOUT_MS,
  );
});
