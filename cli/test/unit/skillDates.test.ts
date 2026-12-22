import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { commitUtcDate } from "../../scripts/baseDiff";
import { skillDateFindings, stampSkillDates } from "../../scripts/skill-dates";
import {
  copyEmptyGitRepo,
  createMinimalGitSandbox,
  type MinimalGitSandbox,
} from "../lib/gitSandbox";

const DAY_MS = 86_400_000;
const D = "2026-06-15";
const day = (offset: number): string =>
  new Date(Date.parse(`${D}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
const SKILLS = "SoT/.omp/plugin/skills";
const skillFile = (name: string): string => `${SKILLS}/${name}/SKILL.md`;
const skill = (name: string, metadata: string, body = "# Body\n"): string =>
  `---\nname: ${name}\ndescription: "Use when testing ${name}."\n${metadata}---\n\n${body}`;
const datedMetadata = (date: string): string => `metadata:\n  updated: "${date}"\n`;
const CHANGED = "# Changed\n";

describe("skill dates against the merge base with origin/main", () => {
  let sandbox: MinimalGitSandbox;
  let cases = 0;

  beforeAll(() => {
    sandbox = createMinimalGitSandbox("skill-dates-");
  });
  afterAll(() => sandbox.dispose());
  afterEach(() => {
    vi.useRealTimers();
  });

  function write(dir: string, files: Readonly<Record<string, string>>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  }

  function commitOn(dir: string, date: string, message: string): void {
    const saved = [process.env["GIT_AUTHOR_DATE"], process.env["GIT_COMMITTER_DATE"]];
    process.env["GIT_AUTHOR_DATE"] = `${date}T12:00:00Z`;
    process.env["GIT_COMMITTER_DATE"] = `${date}T12:00:00Z`;
    try {
      sandbox.git(dir, "add", "-A");
      sandbox.git(dir, "commit", "-q", "-m", message);
    } finally {
      const [author, committer] = saved;
      if (author === undefined) delete process.env["GIT_AUTHOR_DATE"];
      else process.env["GIT_AUTHOR_DATE"] = author;
      if (committer === undefined) delete process.env["GIT_COMMITTER_DATE"];
      else process.env["GIT_COMMITTER_DATE"] = committer;
    }
  }

  function branchFrom(files: Readonly<Record<string, string>>, baseDate = D): string {
    cases += 1;
    const dir = join(sandbox.base, `case-${cases}`);
    copyEmptyGitRepo(dir, { initialBranch: "feature", config: { "core.autocrlf": "false" } });
    write(dir, files);
    commitOn(dir, baseDate, "base");
    sandbox.git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    return dir;
  }

  function changedSkill(baseValue: string, baseDate: string, value: string): string {
    const dir = branchFrom(
      { [skillFile("alpha")]: skill("alpha", datedMetadata(baseValue)) },
      baseDate,
    );
    write(dir, { [skillFile("alpha")]: skill("alpha", datedMetadata(value), CHANGED) });
    return dir;
  }

  const read = (dir: string, path: string): string => readFileSync(join(dir, path), "utf8");

  it("fails a changed skill that keeps an older value of the merge base, naming the skill and the fix", () => {
    expect(skillDateFindings(changedSkill(day(-30), D, day(-30)))).toEqual([
      `${skillFile("alpha")}: the folder of the skill alpha differs from the merge base with origin/main (committed on ${D}), but its metadata.updated "${day(-30)}" is not later than "${day(-30)}" there; run bun run regen`,
    ]);
  });

  it.each([
    ["a date later than the value at the merge base", day(-30), D, D],
    ["the value of the merge base, dated on the day of the merge-base commit", D, D, D],
  ])("passes a changed skill with %s", (_name, baseValue, baseDate, value) => {
    expect(skillDateFindings(changedSkill(baseValue, baseDate, value))).toEqual([]);
  });

  it.each([
    ["the value of the merge base when the merge-base commit is later", D, day(2), D],
    ["a date earlier than the value at the merge base", D, D, day(-1)],
  ])("fails a changed skill with %s", (_name, baseValue, baseDate, value) => {
    expect(skillDateFindings(changedSkill(baseValue, baseDate, value))).toEqual([
      expect.stringContaining(`${skillFile("alpha")}: the folder of the skill alpha differs`),
    ]);
  });

  it("gives the same result on the day after the merge-base commit", () => {
    const dir = changedSkill(D, D, D);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${day(1)}T12:00:00Z`));
    expect(skillDateFindings(dir)).toEqual([]);
  });

  it("passes a new skill folder with any valid date and fails one without a date", () => {
    const dir = branchFrom({ README: "base\n" });
    write(dir, {
      [skillFile("dated")]: skill("dated", datedMetadata("2001-01-01")),
      [skillFile("undated")]: skill("undated", ""),
    });
    expect(skillDateFindings(dir)).toEqual([
      `${skillFile("undated")}: the folder of the skill undated differs from the merge base with origin/main (committed on ${D}), but its metadata.updated is missing or not a real YYYY-MM-DD date; run bun run regen`,
    ]);
    expect(stampSkillDates(dir, D)).toEqual({ dated: ["undated"], failures: [] });
    expect(read(dir, skillFile("undated"))).toBe(skill("undated", datedMetadata(D)));
    expect(skillDateFindings(dir)).toEqual([]);
  });

  it("passes a skill whose folder did not change, whatever its date", () => {
    const dir = branchFrom({ [skillFile("alpha")]: skill("alpha", "") });
    expect(skillDateFindings(dir)).toEqual([]);
  });

  it.each([
    ["the value at the merge base is today", D, D, day(-1), D],
    ["the value at the merge base is older", day(-30), D, day(-30), day(1)],
  ])("writes today and then passes when %s", (_name, baseValue, baseDate, value, today) => {
    const dir = changedSkill(baseValue, baseDate, value);
    expect(stampSkillDates(dir, today)).toEqual({ dated: ["alpha"], failures: [] });
    expect(read(dir, skillFile("alpha"))).toBe(skill("alpha", datedMetadata(today), CHANGED));
    expect(skillDateFindings(dir)).toEqual([]);
  });

  it("counts a committed change of references/, scripts/, or assets/, and not of another file", () => {
    const names = ["refs", "tools", "files", "notice"];
    const dir = branchFrom(
      Object.fromEntries(
        names.map((name) => [skillFile(name), skill(name, datedMetadata(day(-30)))]),
      ),
    );
    write(dir, {
      [`${SKILLS}/refs/references/a.md`]: "# A\n",
      [`${SKILLS}/tools/scripts/run.sh`]: "echo run\n",
      [`${SKILLS}/files/assets/shell.html`]: "<p></p>\n",
      [`${SKILLS}/notice/LICENSE`]: "MIT\n",
    });
    commitOn(dir, day(1), "change");
    expect(stampSkillDates(dir, day(1)).dated).toEqual(["files", "refs", "tools"]);
  });

  it.each(["9999-99-99", "2026-02-30"])(
    "fails the impossible date %s and the write repairs it",
    (impossible) => {
      const dir = changedSkill(day(-30), D, impossible);
      expect(skillDateFindings(dir)).toEqual([
        expect.stringContaining("is missing or not a real YYYY-MM-DD date; run bun run regen"),
      ]);
      expect(stampSkillDates(dir, D)).toEqual({ dated: ["alpha"], failures: [] });
      expect(read(dir, skillFile("alpha"))).toBe(skill("alpha", datedMetadata(D), CHANGED));
      expect(skillDateFindings(dir)).toEqual([]);
    },
  );

  it("fails a committed date two days after the HEAD commit, on any day of the run", () => {
    const dir = changedSkill(day(-30), D, day(2));
    commitOn(dir, D, "change");
    const findings = [
      `${skillFile("alpha")}: the folder of the skill alpha differs from the merge base with origin/main (committed on ${D}), but its metadata.updated "${day(2)}" is in the future, later than ${day(1)}; run bun run regen`,
    ];
    expect(skillDateFindings(dir)).toEqual(findings);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${day(400)}T12:00:00Z`));
    expect(skillDateFindings(dir)).toEqual(findings);
  });

  it("passes a committed date one day after the HEAD commit", () => {
    const dir = changedSkill(day(-30), D, day(1));
    commitOn(dir, D, "change");
    expect(skillDateFindings(dir)).toEqual([]);
  });

  it("passes a future date in an uncommitted edit, and the write replaces it with today", () => {
    const dir = changedSkill(day(-30), D, day(2));
    expect(skillDateFindings(dir)).toEqual([]);
    expect(stampSkillDates(dir, D)).toEqual({ dated: ["alpha"], failures: [] });
    expect(read(dir, skillFile("alpha"))).toBe(skill("alpha", datedMetadata(D), CHANGED));
  });

  it("fails when HEAD names no commit", () => {
    cases += 1;
    const dir = join(sandbox.base, `case-${cases}`);
    copyEmptyGitRepo(dir);
    expect(skillDateFindings(dir)).toEqual([
      "HEAD names no commit, so the skill date check has no base. Commit first.",
    ]);
  });

  it("writes no byte and reports a failure when the value at the merge base is in the future", () => {
    const dir = changedSkill(day(30), D, day(-1));
    const before = read(dir, skillFile("alpha"));
    expect(stampSkillDates(dir, D)).toEqual({
      dated: [],
      failures: [
        `${skillFile("alpha")}: metadata.updated is "${day(30)}" at the merge base with origin/main, so today's date "${D}" cannot pass the skill date check; correct that date on origin/main first`,
      ],
    });
    expect(read(dir, skillFile("alpha"))).toBe(before);
  });

  it("refuses a metadata shape that a line edit cannot set and leaves the file", () => {
    const flow = skill("flow", `metadata: { updated: "${day(-30)}" }\n`);
    const dir = branchFrom({ [skillFile("flow")]: flow });
    write(dir, { [skillFile("flow")]: `${flow}${CHANGED}` });
    expect(stampSkillDates(dir, D)).toEqual({
      dated: [],
      failures: [
        `${skillFile("flow")}: cannot set metadata.updated with a line edit; set it to "${D}" by hand`,
      ],
    });
    expect(read(dir, skillFile("flow"))).toBe(`${flow}${CHANGED}`);
  });

  it("formats read-only git failure messages without --no-optional-locks", () => {
    const dir = branchFrom({ README: "base\n" });
    let message = "";
    try {
      commitUtcDate(dir, "not-a-commit");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/\bgit\s+show\b/u);
    expect(message).toContain("not-a-commit");
    expect(message).not.toContain("--no-optional-locks");
  });
});
