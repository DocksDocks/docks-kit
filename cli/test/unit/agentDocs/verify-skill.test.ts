import { existsSync } from "node:fs";
import path, { join } from "node:path";
import { describe, expect, it } from "vitest";

import { isInside, parentFolders, pathSegments } from "../../../src/agentDocs/verifySkill";

import {
  AGENT_DOCS_HOST_SUPPORTED,
  IS_ROOT,
  MARKED_SKILL,
  MARKS,
  VERIFY_SKILL,
  expectRun,
  expectUsage,
  fixture,
  run,
} from "../../lib/agentDocs/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "verify-skill detect",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("a present skill prints no link line, also when .claude/skills links to .agents/skills", () => {
      const own = fixture({ files: { ".agents/skills/verify/SKILL.md": VERIFY_SKILL } });
      expectRun(run("verify-skill", ["detect"], own), 0, ["verify skill: present"]);
      const linkedFolder = fixture({
        files: { ".agents/skills/verify/SKILL.md": VERIFY_SKILL },
        links: { ".claude/skills": "../.agents/skills" },
      });
      expectRun(run("verify-skill", ["detect"], linkedFolder), 0, ["verify skill: present"]);
    });

    it("one line per not observed mark", () => {
      const fx = fixture({ files: { ".agents/skills/verify/SKILL.md": MARKED_SKILL } });
      expectRun(run("verify-skill", ["detect"], fx), 0, [
        "verify skill: present",
        ...MARKS.map((m) => `verify unverified: ${m}`),
      ]);
    });

    it("a skill under .claude/skills is no verify skill", () => {
      const folder = fixture({ files: { ".claude/skills/verify/SKILL.md": VERIFY_SKILL } });
      expectRun(run("verify-skill", ["detect"], folder), 0, ["verify skill: missing"]);
    });

    it("no skill", () => {
      expectRun(run("verify-skill", ["detect"], fixture()), 0, ["verify skill: missing"]);
    });

    it.skipIf(IS_ROOT)("an unreadable skill prints the ERROR line", () => {
      const fx = fixture({
        files: { ".agents/skills/verify/SKILL.md": VERIFY_SKILL },
        modes: { ".agents/skills/verify/SKILL.md": 0o000 },
      });
      // (b) the old block printed the same lines and exited 0.
      expectRun(
        run("verify-skill", ["detect"], fx),
        2,
        [
          "verify skill: present",
          "ERROR verify skill check failed: cannot read .agents/skills/verify/SKILL.md",
        ],
        "verify-skill: cannot read .agents/skills/verify/SKILL.md (EACCES); make it readable and run detect again\n",
      );
    });
  },
);

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "verify-skill write-gate",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("refuses a symlink, a symlinked parent folder, and a path outside the repository, and accepts the rest", () => {
      const fx = fixture({
        files: { "real.md": "real\n" },
        links: { "link.md": "real.md", out: "..", ".claude/skills": "../.agents/skills" },
        dirs: [".agents/skills"],
      });
      const paths = [
        "link.md",
        "out/new.md",
        ".agents/skills/verify/SKILL.md",
        ".claude/skills/verify",
        "new/deep/file.md",
        "real.md",
      ];
      // .claude/skills stays inside the repository, but the write would land in .agents/skills, not at the path checked.
      expectRun(run("verify-skill", ["write-gate", ...paths], fx), 0, [
        "target occupied: link.md is a symlink",
        "target occupied: out/new.md resolves outside the repository",
        "target occupied: .claude/skills/verify has the symlink .claude/skills as a parent folder",
      ]);
      expectRun(run("verify-skill", ["write-gate", ".agents/skills/verify/SKILL.md"], fx), 0, []);
      expectUsage(run("verify-skill", ["write-gate"], fx), "verify-skill");
    });

    it("refuses a path below an in-repository symlink to a folder, at any depth, and still accepts missing parents", () => {
      const fx = fixture({
        dirs: ["agents-real/skills/verify", "real/skills"],
        links: {
          ".agents": "agents-real",
          "real/skills/verify": "../../agents-real/skills/verify",
        },
      });
      expectRun(
        run(
          "verify-skill",
          [
            "write-gate",
            ".agents/skills/verify/SKILL.md",
            "real/skills/verify/SKILL.md",
            "real/skills/new/deep/SKILL.md",
          ],
          fx,
        ),
        0,
        [
          "target occupied: .agents/skills/verify/SKILL.md has the symlink .agents as a parent folder",
          "target occupied: real/skills/verify/SKILL.md has the symlink real/skills/verify as a parent folder",
        ],
      );
    });

    it.skipIf(IS_ROOT)("refuses a path whose nearest folder cannot be entered", () => {
      const fx = fixture({ dirs: ["locked"], modes: { locked: 0o000 } });
      expectRun(run("verify-skill", ["write-gate", "locked/new.md"], fx), 0, [
        "target occupied: cannot resolve the folder of locked/new.md",
      ]);
    });

    it("refuses a path with a .. segment, also through a symlink or a missing folder", () => {
      const fx = fixture({ links: { link: ".." } });
      expectRun(run("verify-skill", ["write-gate", "link/../x", "missing/../../x"], fx), 0, [
        "target occupied: link/../x holds a .. segment",
        "target occupied: missing/../../x holds a .. segment",
      ]);
    });

    it("splits only at `/` on POSIX, so a backslash stays part of a name and a new parent folder still passes", () => {
      const fx = fixture({ dirs: ["real"], links: { link: "real" } });
      const paths = ["link\\x.md", "new\\..\\x.md", "fresh\\dir/file.md", "link/x.md"];
      expectRun(run("verify-skill", ["write-gate", ...paths], fx), 0, [
        "target occupied: link/x.md has the symlink link as a parent folder",
      ]);
    });
  },
);

// The write gate splits a target with the separators of the host; both hosts run here without a real Windows link.
describe("verify-skill write-gate path parts", () => {
  it.each([
    {
      host: "POSIX",
      api: path.posix,
      target: "a/b/c.md",
      parents: ["a", "a/b"],
      segments: ["a", "b", "c.md"],
    },
    {
      host: "POSIX",
      api: path.posix,
      target: "a\\..\\b.md",
      parents: [],
      segments: ["a\\..\\b.md"],
    },
    {
      host: "POSIX",
      api: path.posix,
      target: "/r//a/b.md",
      parents: ["/r", "/r//a"],
      segments: ["r", "", "a", "b.md"],
    },
    {
      host: "Windows",
      api: path.win32,
      target: "link\\skills\\SKILL.md",
      parents: ["link", "link\\skills"],
      segments: ["link", "skills", "SKILL.md"],
    },
    {
      host: "Windows",
      api: path.win32,
      target: "a/b\\c.md",
      parents: ["a", "a/b"],
      segments: ["a", "b", "c.md"],
    },
    {
      host: "Windows",
      api: path.win32,
      target: "C:\\repo\\link\\x.md",
      parents: ["C:\\repo", "C:\\repo\\link"],
      segments: ["repo", "link", "x.md"],
    },
    {
      host: "Windows",
      api: path.win32,
      target: "link\\..\\x.md",
      parents: ["link", "link\\.."],
      segments: ["link", "..", "x.md"],
    },
  ])("$host $target", ({ api, target, parents, segments }) => {
    expect(parentFolders(target, api)).toEqual(parents);
    expect(pathSegments(target, api)).toEqual(segments);
  });

  it.each([
    { host: "POSIX", api: path.posix, resolved: "/r", inside: true },
    { host: "POSIX", api: path.posix, resolved: "/r/a", inside: true },
    { host: "POSIX", api: path.posix, resolved: "/rx", inside: false },
    { host: "Windows", api: path.win32, resolved: "C:\\r\\a", inside: true },
    { host: "Windows", api: path.win32, resolved: "C:\\rx", inside: false },
  ])("$host $resolved inside the repository: $inside", ({ api, resolved, inside }) => {
    const root = api === path.posix ? "/r" : "C:\\r";
    expect(isInside(root, resolved, api)).toBe(inside);
  });
});

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "verify-skill entry-gate",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("names .agents/skills/verify when an entry is there, a dangling link included, and no .claude entry; an unknown command is a usage error", () => {
      const fx = fixture({
        dirs: [".agents/skills/verify"],
        links: { ".claude/skills/verify": "../../.agents/skills/verify" },
      });
      expectRun(run("verify-skill", ["entry-gate"], fx), 0, [
        "target occupied: .agents/skills/verify exists",
      ]);
      const dangling = fixture({ links: { ".agents/skills/verify": "../../gone" } });
      expectRun(run("verify-skill", ["entry-gate"], dangling), 0, [
        "target occupied: .agents/skills/verify exists",
      ]);
      expectRun(run("verify-skill", ["entry-gate"], fixture()), 0, []);
      expectUsage(run("verify-skill", ["bogus"], fx), "verify-skill");
    });
  },
);

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "verify-skill link",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("is a usage error that names no link command and creates no .claude entry", () => {
      const fx = fixture({ files: { ".agents/skills/verify/SKILL.md": VERIFY_SKILL } });
      const result = run("verify-skill", ["link"], fx);
      expectUsage(result, "verify-skill");
      expect(result.stderr).not.toMatch(/\blink\b/u);
      expect(existsSync(join(fx.dir, ".claude"))).toBe(false);
    });
  },
);
