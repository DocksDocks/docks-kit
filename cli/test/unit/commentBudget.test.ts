import { cpSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { budgetFindings, commentBytes } from "../../scripts/comment-budget";
import {
  copyBareGitRepo,
  copyEmptyGitRepo,
  createMinimalGitSandbox,
  type MinimalGitSandbox,
} from "../lib/gitSandbox";

const CODE = "export const value = 1;\nexport const other = 2;\nexport const third = 3;\n";
const ONE = `// one\n${CODE}`;
const TWO = `// one\n// two\n${CODE}`;

describe("comment budget", () => {
  it.each([
    ["a line comment", "const a = 1; // one\n", 6],
    ["a doc comment", "/** One. */\nconst a = 1;\n", 11],
    [
      "a lint directive like any comment",
      "// oxlint-disable-next-line no-console\nconsole.log(1);\n",
      38,
    ],
    ["a type directive like any comment", "// @ts-expect-error: test\nconst a: number = '';\n", 25],
    ["a pure annotation like any comment", "const a = /*#__PURE__*/ f();\n", 13],
    ["comment marks inside a string", "const url = 'https://example.com/*x*/';\n", 0],
  ])("counts %s", (_name, text, bytes) => {
    expect(commentBytes(text)).toBe(bytes);
  });

  it("counts only the comment of a .tsx text with JSX", () => {
    expect(commentBytes('// one\nexport const view = <div className="a">x</div>;\n', true)).toBe(6);
  });
});

describe("comment budget against the merge base with origin/main", () => {
  let sandbox: MinimalGitSandbox;
  let remote: string;
  let template: string;
  let cases = 0;

  beforeAll(() => {
    sandbox = createMinimalGitSandbox("comment-budget-");
    remote = join(sandbox.base, "remote.git");
    const seed = join(sandbox.base, "seed");
    template = join(sandbox.base, "template");
    copyBareGitRepo(remote, "main");
    copyEmptyGitRepo(seed, { initialBranch: "main" });
    writeFileSync(join(seed, "README"), "init\n");
    sandbox.git(seed, "add", "--", "README");
    sandbox.git(seed, "commit", "-q", "-m", "init");
    sandbox.git(seed, "remote", "add", "origin", remote);
    sandbox.git(seed, "push", "-q", "origin", "main");
    sandbox.git(sandbox.base, "clone", "-q", remote, template);
  });
  afterAll(() => sandbox.dispose());

  function clone(): string {
    cases += 1;
    const dir = join(sandbox.base, `case-${cases}`);
    cpSync(template, dir, { recursive: true });
    return dir;
  }

  function write(dir: string, files: Readonly<Record<string, string | Buffer>>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  }

  function commit(dir: string, files: Readonly<Record<string, string | Buffer>>): void {
    write(dir, files);
    sandbox.git(dir, "add", "-A");
    sandbox.git(dir, "commit", "-q", "-m", "change");
  }

  function publish(dir: string): void {
    sandbox.git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  }

  function branchFrom(files: Readonly<Record<string, string | Buffer>>): string {
    const dir = clone();
    commit(dir, files);
    publish(dir);
    sandbox.git(dir, "checkout", "-q", "-b", "feature");
    return dir;
  }

  function moveMain(dir: string, files: Readonly<Record<string, string>>): void {
    sandbox.git(dir, "checkout", "-q", "--detach", "origin/main");
    commit(dir, files);
    publish(dir);
  }

  it("reports a file that gains comments with its growth in bytes and the fix", () => {
    const dir = branchFrom({ "src/a.ts": ONE });
    write(dir, { "src/a.ts": TWO });
    expect(budgetFindings(dir)).toEqual([
      expect.stringMatching(
        /^src\/a\.ts: 6 new comment bytes, 12 against 6 in src\/a\.ts at the merge base with origin\/main\. Move each new comment to its home: /,
      ),
    ]);
  });

  it("passes a file that loses comments", () => {
    const dir = branchFrom({ "a.ts": TWO });
    commit(dir, { "a.ts": ONE });
    expect(budgetFindings(dir)).toEqual([]);
  });

  it("gives a new file a budget of 0", () => {
    const dir = branchFrom({ "a.ts": CODE });
    commit(dir, { "b.ts": ONE });
    expect(budgetFindings(dir)).toEqual([
      expect.stringMatching(/^b\.ts: 6 new comment bytes, 6 against 0 in no file /),
    ]);
  });

  it.each([
    ["git mv", (dir: string): void => void sandbox.git(dir, "mv", "src/a.ts", "lib/b.ts")],
    [
      "a move that git does not track yet",
      (dir: string): void => renameSync(join(dir, "src", "a.ts"), join(dir, "lib", "b.ts")),
    ],
  ])("keeps the budget of the old path after %s", (_name, move) => {
    const dir = branchFrom({ "src/a.ts": TWO });
    mkdirSync(join(dir, "lib"));
    move(dir);
    expect(budgetFindings(dir)).toEqual([]);
  });

  it.each([
    ["an excluded path", "cli/test/fixtures/f.ts", "cli/src/f.ts"],
    ["a file that is not code", "notes.txt", "notes.ts"],
  ])("gives a file that moves in from %s a budget of 0", (_name, from, to) => {
    const dir = branchFrom({ [from]: TWO });
    mkdirSync(dirname(join(dir, to)), { recursive: true });
    sandbox.git(dir, "mv", from, to);
    expect(budgetFindings(dir)).toEqual([
      expect.stringContaining(`${to}: 12 new comment bytes, 12 against 0 in no file `),
    ]);
  });

  it("gives a regular file that replaces a link a budget of 0", () => {
    const dir = clone();
    sandbox.git(dir, "config", "core.symlinks", "true");
    write(dir, { target: "// one" });
    const blob = sandbox.git(dir, "hash-object", "-w", "target").trim();
    sandbox.git(dir, "update-index", "--add", "--cacheinfo", `120000,${blob},a.ts`);
    sandbox.git(dir, "commit", "-q", "-m", "link");
    publish(dir);
    write(dir, { "a.ts": ONE });
    expect(budgetFindings(dir)).toEqual([
      expect.stringContaining("a.ts: 6 new comment bytes, 6 against 0 in no file "),
    ]);
  });

  it("measures each part of a split file against its own path, so a moved comment is new", () => {
    const dir = branchFrom({ "a.ts": TWO });
    commit(dir, { "a.ts": ONE, "b.ts": `// two\n${CODE.replace("value", "split")}` });
    expect(budgetFindings(dir)).toEqual([
      expect.stringMatching(/^b\.ts: 6 new comment bytes, 6 against 0 in no file /),
    ]);
  });

  it("checks nothing for a deleted file", () => {
    const dir = branchFrom({ "a.ts": TWO });
    unlinkSync(join(dir, "a.ts"));
    expect(budgetFindings(dir)).toEqual([]);
  });

  it("counts only uncommitted and untracked changes when HEAD is origin/main", () => {
    const dir = clone();
    commit(dir, { "a.ts": ONE });
    publish(dir);
    expect(budgetFindings(dir)).toEqual([]);
    write(dir, { "a.ts": TWO, "new.ts": ONE });
    expect(budgetFindings(dir)).toEqual([
      expect.stringMatching(/^a\.ts: 6 new comment bytes/),
      expect.stringMatching(/^new\.ts: 6 new comment bytes/),
    ]);
  });

  it("fails with the fetch command when origin/main is missing", () => {
    const dir = branchFrom({ "a.ts": CODE });
    sandbox.git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    expect(budgetFindings(dir)).toEqual([
      "origin/main does not exist, so the comment budget has no base. Run: git fetch origin main:refs/remotes/origin/main",
    ]);
    sandbox.git(dir, "fetch", "-q", "origin", "main:refs/remotes/origin/main");
    expect(budgetFindings(dir)).toEqual([]);
  });

  it("fails with the unshallow command when a shallow clone has no merge base", () => {
    const dir = branchFrom({ "a.ts": CODE });
    commit(dir, { "a.ts": ONE });
    sandbox.git(dir, "push", "-q", "origin", "feature:shallow-case");
    const shallow = join(sandbox.base, "shallow");
    const url = pathToFileURL(remote).href;
    sandbox.git(
      sandbox.base,
      "clone",
      "-q",
      "--depth",
      "1",
      "--branch",
      "shallow-case",
      url,
      shallow,
    );
    sandbox.git(shallow, "fetch", "-q", "--depth", "1", "origin", "main:refs/remotes/origin/main");
    expect(budgetFindings(shallow)).toEqual([
      "HEAD and origin/main have no merge base in this clone, so the comment budget has no base. Run: git fetch --unshallow",
    ]);
    sandbox.git(shallow, "fetch", "-q", "--unshallow");
    expect(budgetFindings(shallow)).toEqual([expect.stringMatching(/^a\.ts: 6 new comment bytes/)]);
  });

  it("compares a pull request merge commit with the base branch it merges into", () => {
    const dir = branchFrom({ "x.ts": CODE, "y.ts": CODE });
    commit(dir, { "y.ts": ONE });
    moveMain(dir, { "x.ts": ONE });
    sandbox.git(dir, "merge", "-q", "--no-ff", "-m", "merge", "feature");
    expect(budgetFindings(dir)).toEqual([expect.stringMatching(/^y\.ts: 6 new comment bytes/)]);
  });

  it("passes a file that only origin/main changed after the merge base", () => {
    const dir = branchFrom({ "x.ts": ONE, "y.ts": CODE });
    commit(dir, { "y.ts": CODE.replace("value", "changed") });
    moveMain(dir, { "x.ts": CODE });
    sandbox.git(dir, "checkout", "-q", "feature");
    expect(budgetFindings(dir)).toEqual([]);
  });

  it("moves the base when the branch merges origin/main", () => {
    const dir = branchFrom({ "x.ts": CODE, "y.ts": CODE });
    commit(dir, { "y.ts": ONE });
    moveMain(dir, { "x.ts": ONE });
    sandbox.git(dir, "checkout", "-q", "feature");
    sandbox.git(dir, "merge", "-q", "--no-ff", "-m", "merge main", "origin/main");
    expect(budgetFindings(dir)).toEqual([expect.stringMatching(/^y\.ts: 6 new comment bytes/)]);
  });

  it("skips the generated, fixture, and golden paths and every file that is not code", () => {
    const dir = branchFrom({ "README.md": "base\n" });
    commit(dir, {
      "cli/test/fixtures/b.ts": ONE,
      "cli/test/goldens/c.ts": ONE,
      "SoT/.omp/plugin/extensions/talk.js": ONE,
      "notes.md": ONE,
    });
    write(dir, { "src/deep/d.ts": ONE });
    expect(budgetFindings(dir)).toEqual([
      expect.stringMatching(/^src\/deep\/d\.ts: 6 new comment bytes/),
    ]);
  });

  it("measures a file that is not valid UTF-8 the same way at the merge base and now", () => {
    const latin1 = Buffer.from(`// caf\u00e9\n${CODE}`, "latin1");
    const dir = branchFrom({ "a.ts": latin1 });
    commit(dir, { "a.ts": Buffer.concat([latin1, Buffer.from("export const more = 4;\n")]) });
    expect(budgetFindings(dir)).toEqual([]);
  });

  it("names a code file that the parser cannot read", () => {
    const dir = branchFrom({ "a.ts": CODE });
    write(dir, { "lib/binary.js": Buffer.from([0, 1, 2, 0x89, 0x50, 0x4e, 0x47, 0x0a]) });
    expect(() => budgetFindings(dir)).toThrow(/^lib\/binary\.js: the comment budget cannot parse/);
  });
});
