import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The Self-check block of the write-skill durable-anchor rules, which the kit plugin ships, run
 * with `bash` from a fixture root as an agent runs it. The block is Bash code that needs `bash`,
 * `awk`, and `grep`, so the suite does not run on Windows.
 */
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
const REFERENCE = join(
  REPO_ROOT,
  "SoT/.omp/plugin/skills/write-skill/references/durable-anchors.md",
);
const HEADING = "\n## Self-check (inline, no tooling required)\n";
const FENCE = "\n```bash\n";
const AWK_OPEN = "LC_ALL=C awk '";
const AWK_CLOSE = '\' < "$f"';
/** The doc that each case scans, from the fixture root. */
const DOC = "docs/guide.md";
/** Anchor candidates of each kind: dot parts, a file and a fictional path, an absolute path, a URL host. */
const ANCHOR_LINES = [
  "See ./gone.md:4 and ../gone.md:5.",
  "See docs/real.md:2 and src/api/users.ts:87.",
  "See /abs/x.md:3 and https://127.0.0.1:4010.",
].join("\n");
const ANCHOR_PREFIX = "live line anchor (convert to durable grammar)";
const TIME_WORD_PREFIX = "time-word candidate (rewrite unless inside a BAD example, rule C)";

/** The first `bash` fence after the Self-check heading. */
function selfCheckBlock(): string {
  const text = readFileSync(REFERENCE, "utf8");
  const section = text.indexOf(HEADING);
  if (section < 0) throw new Error(`missing the Self-check heading in ${REFERENCE}`);
  const open = text.indexOf(FENCE, section);
  if (open < 0) throw new Error(`missing the Self-check block in ${REFERENCE}`);
  const body = open + FENCE.length;
  return text.slice(body, text.indexOf("\n```", body));
}

/** The awk program of the block: the text between its `awk '` and its `' < "$f"`. */
function awkProgram(block: string): string {
  const open = block.indexOf(AWK_OPEN);
  const close = block.indexOf(AWK_CLOSE, open);
  if (open < 0 || close < 0) throw new Error("missing the awk scan in the Self-check block");
  return block.slice(open + AWK_OPEN.length, close);
}

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fixture root with `docs/guide.md` holding `doc` and an existing `docs/real.md`. */
function fixtureRoot(doc: string): string {
  const root = mkdtempSync(join(tmpdir(), "durable-anchors-"));
  roots.push(root);
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, DOC), `${doc}\n`);
  writeFileSync(join(root, "docs", "real.md"), "real\n");
  return root;
}

/** Runs the Self-check block on `docs/guide.md` from `root`, with only `PATH` and `LC_ALL=C`. */
function runBlock(root: string) {
  const run = spawnSync("bash", ["--norc", "--noprofile", "-c", selfCheckBlock(), "_", DOC], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", LC_ALL: "C" },
  });
  if (run.error) throw run.error;
  return { status: run.status, stdout: run.stdout };
}

describe.skipIf(process.platform === "win32")("durable-anchors Self-check", () => {
  it("reports each missing dot-component anchor without a target check", () => {
    expect(runBlock(fixtureRoot(ANCHOR_LINES))).toEqual({
      status: 0,
      stdout: [
        `${ANCHOR_PREFIX}: ${DOC}:1 ./gone.md:4`,
        `${ANCHOR_PREFIX}: ${DOC}:1 ../gone.md:5`,
        `${ANCHOR_PREFIX}: ${DOC}:2 docs/real.md:2`,
        `${ANCHOR_PREFIX}: ${DOC}:3 /abs/x.md:3`,
        "",
      ].join("\n"),
    });
  });

  it.each(["currently", "as of today", "now has", "recently"])(
    "prints a time-word candidate for the phrase %s",
    (phrase) => {
      expect(runBlock(fixtureRoot(`It ${phrase} works.`))).toEqual({
        status: 0,
        stdout: `${TIME_WORD_PREFIX}: ${DOC}:1:It ${phrase} works.\n`,
      });
    },
  );

  it("labels dot-component candidates dot in the awk scan alone", () => {
    const run = spawnSync("awk", [awkProgram(selfCheckBlock())], {
      input: `${ANCHOR_LINES}\n`,
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", LC_ALL: "C" },
    });
    if (run.error) throw run.error;
    expect({ status: run.status, stdout: run.stdout }).toEqual({
      status: 0,
      stdout: [
        "1:dot:./gone.md:4",
        "1:dot:../gone.md:5",
        "2:lookup:docs/real.md:2",
        "2:lookup:src/api/users.ts:87",
        "3:absolute:/abs/x.md:3",
        "3:url://127.0.0.1:4010",
        "",
      ].join("\n"),
    });
  });
});
