import { spawnSync } from "node:child_process";
import { rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  AGENT_DOCS_HOST_SUPPORTED,
  BASE,
  BASE_FILES,
  C3_ALONE,
  C3_CASE,
  C3_CLAUDE_FOLDER,
  C3_LINK,
  C3_NEXT_TO,
  C3_CLAUDE_LINK,
  C3_NO_FILE,
  C3_PERSONAL,
  C4,
  C4_LINK,
  C4_OTHER,
  CASE_SENSITIVE_NAMES,
  type Fixture,
  IS_ROOT,
  LINKS_BLOCK,
  ROOT_AGENTS,
  SCAN_FAILED,
  STALE,
  TEST_SKILL,
  expectRun,
  fixture,
  routed,
  run,
  skill,
} from "../../lib/agentDocs/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const PR_FILE = "pull-request template: .github/pull_request_template.md (file)";
const C2_UNROUTED = (node: string): string => `FAIL C2 node not routed from root: ${node}`;
// The lines of a case variant: a case-insensitive disk opens it through the exact name, a case-sensitive one does not.
const variant = (name: string, file: string, loaded: string): string =>
  CASE_SENSITIVE_NAMES ? C3_CASE(name, file) : loaded;

/** The detect lines of a fixture with the base files: `lines` sit between the Step 0 head and tail. */
const baseDetect = (fx: Fixture, ...lines: ReadonlyArray<string>): Array<string> => [
  fx.dir,
  "root AGENTS.md: present",
  ".agents/skills: present",
  ...lines,
  PR_FILE,
  "verify skill: present",
];

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  ".claude entries and root context files in detect and check",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("a .claude, .claude/skills, or .claude/agents symlink is reported with its target as read, wherever it points, and stops every other reader", () => {
      const outside = fixture({
        git: false,
        files: {
          "CLAUDE.md": "rules\n",
          "skills/x/SKILL.md": TEST_SKILL,
          "agents/rev.md": "# Rev\n",
          "settings.json": "{}\n",
          "commands/deploy.md": "# Deploy\n",
        },
      });
      const whole = fixture({ ...BASE, links: { ".claude": outside.dir } });
      expectRun(run("agent-first", ["detect"], whole), 0, [
        whole.dir,
        `legacy link: .claude -> ${outside.dir}`,
      ]);
      expectRun(run("agent-first", ["check"], whole), 2, [
        C3_CLAUDE_LINK(".claude", outside.dir),
        LINKS_BLOCK,
      ]);

      // A .claude/skills link inside the repository is not followed either, and no .claude entry is classified.
      const agentsTarget = `../../${basename(outside.dir)}/agents`;
      const parts = fixture({
        ...BASE,
        files: { ...BASE_FILES, ".claude/settings.json": "{}\n" },
        links: { ".claude/skills": "../.agents/skills", ".claude/agents": agentsTarget },
      });
      expectRun(run("agent-first", ["detect"], parts), 0, [
        parts.dir,
        `legacy link: .claude/agents -> ${agentsTarget}`,
        "legacy link: .claude/skills -> ../.agents/skills",
      ]);
      expectRun(run("agent-first", ["check"], parts), 2, [
        C4_LINK(".claude/agents", agentsTarget),
        C4_LINK(".claude/skills", "../.agents/skills"),
        LINKS_BLOCK,
      ]);

      // A .claude link that stays inside the repository is not followed either.
      const inside = fixture({
        ...BASE,
        files: { ...BASE_FILES, "claude-agents/rev.md": "# Rev\n" },
        links: { ".claude": "claude-config", "claude-config/agents": "../claude-agents" },
        dirs: ["claude-config/skills/local"],
      });
      expectRun(run("agent-first", ["detect"], inside), 0, [
        inside.dir,
        "legacy link: .claude -> claude-config",
      ]);
      expectRun(run("agent-first", ["check"], inside), 2, [
        C3_CLAUDE_LINK(".claude", "claude-config"),
        LINKS_BLOCK,
      ]);
    });

    it("a file that reaches its target through a legacy link is not read: the link stops detect and check first", () => {
      // If C6 or C9 read the skill through the .claude link, its description would give a FAIL C6 line.
      const outside = fixture({
        git: false,
        files: { "verify/SKILL.md": skill("verify", "Does things.") },
      });
      const fx = fixture({
        git: true,
        files: { ...BASE_FILES, ".agents/skills/verify/SKILL.md": undefined },
        links: {
          ".claude": outside.dir,
          ".agents/skills/verify/SKILL.md": "../../../.claude/verify/SKILL.md",
        },
      });
      expectRun(run("agent-first", ["detect"], fx), 0, [
        fx.dir,
        `legacy link: .claude -> ${outside.dir}`,
      ]);
      expectRun(run("agent-first", ["check"], fx), 2, [
        C3_CLAUDE_LINK(".claude", outside.dir),
        LINKS_BLOCK,
      ]);
    });

    it("each other .claude entry, dot names too, is a legacy other entry that is only reported", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          ".claude/commands/deploy.md": "# Deploy\n",
          ".claude/.mcp.json": "{}\n",
          ".claude/settings.json": "{}\n",
        },
      });
      const lines = [
        "legacy settings: .claude/settings.json",
        "legacy other: .claude/.mcp.json",
        "legacy other: .claude/commands",
      ];
      expectRun(run("agent-first", ["detect"], fx), 0, baseDetect(fx, ...lines));
      expectRun(run("agent-first", ["check"], fx), 0, [
        C4(".claude/settings.json"),
        C4_OTHER(".claude/.mcp.json"),
        C4_OTHER(".claude/commands"),
      ]);
    });

    it.skipIf(IS_ROOT)(
      "an unreadable .claude/agents stops detect and check at the legacy scan",
      () => {
        const fx = fixture({
          ...BASE,
          files: { ...BASE_FILES, ".claude/settings.json": "{}\n" },
          dirs: [".claude/agents"],
          modes: { ".claude/agents": 0o000 },
        });
        const cannotList =
          "agent-docs: cannot list the folder .claude/agents (EACCES); make it readable and run the check again\n";
        expectRun(run("agent-first", ["detect"], fx), 2, [fx.dir, SCAN_FAILED], cannotList);
        expectRun(run("agent-first", ["check"], fx), 2, [SCAN_FAILED], cannotList);
      },
    );

    it("an ignored CLAUDE.md, .claude/CLAUDE.md, or CLAUDE.local.md counts at any depth; one under node_modules does not", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          ".gitignore": "CLAUDE.md\n.claude/\nCLAUDE.local.md\n",
          "CLAUDE.md": "rules\n",
          ".claude/CLAUDE.md": "rules\n",
          "api/CLAUDE.md": "rules\n",
          "api/.claude/CLAUDE.md": "rules\n",
          "api/CLAUDE.local.md": "mine\n",
          "node_modules/pkg/CLAUDE.md": "package rules\n",
        },
      });
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(
          fx,
          "legacy: .claude/CLAUDE.md",
          "legacy: CLAUDE.md",
          "legacy: api/.claude/CLAUDE.md",
          "legacy: api/CLAUDE.md",
          "personal: api/CLAUDE.local.md",
        ),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        C3_CLAUDE_FOLDER(".claude/CLAUDE.md"),
        C3_NEXT_TO("CLAUDE.md"),
        C3_CLAUDE_FOLDER("api/.claude/CLAUDE.md"),
        C3_PERSONAL("api/CLAUDE.local.md"),
        C3_ALONE("api/CLAUDE.md"),
      ]);
    });

    it("a case variant of node_modules is skipped only when it is the same folder as node_modules", () => {
      // A case-insensitive disk keeps one folder for both spellings; a case-sensitive disk keeps another folder.
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "Node_Modules/CLAUDE.md": "rules\n" },
      });
      const file = "Node_Modules/CLAUDE.md";
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(fx, ...(CASE_SENSITIVE_NAMES ? [`legacy: ${file}`] : [])),
      );
      expectRun(run("agent-first", ["check"], fx), 0, CASE_SENSITIVE_NAMES ? [C3_ALONE(file)] : []);
    });

    it.skipIf(!CASE_SENSITIVE_NAMES)(
      "a .Git or Node_Modules folder next to the exact name is another folder, and its CLAUDE.md counts",
      () => {
        const fx = fixture({
          ...BASE,
          files: {
            ...BASE_FILES,
            "node_modules/pkg/CLAUDE.md": "package rules\n",
            "Node_Modules/CLAUDE.md": "rules\n",
            ".Git/CLAUDE.md": "rules\n",
          },
        });
        expectRun(
          run("agent-first", ["detect"], fx),
          0,
          baseDetect(fx, "legacy: .Git/CLAUDE.md", "legacy: Node_Modules/CLAUDE.md"),
        );
        expectRun(run("agent-first", ["check"], fx), 0, [
          C3_ALONE(".Git/CLAUDE.md"),
          C3_ALONE("Node_Modules/CLAUDE.md"),
        ]);
      },
    );

    it("a tracked CLAUDE.md, .claude/CLAUDE.md, or CLAUDE.local.md that the work tree no longer has is gone", () => {
      const removed = ["CLAUDE.md", ".claude/CLAUDE.md", "docs/CLAUDE.md", "CLAUDE.local.md"];
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          ...Object.fromEntries(removed.map((file) => [file, "rules\n"])),
          "tools/CLAUDE.md": "rules\n",
        },
      });
      const add = spawnSync("git", ["add", "-A"], { cwd: fx.dir, env: fx.env, encoding: "utf8" });
      expect(add.status, `git add: ${add.stderr}`).toBe(0);
      // The index still lists each removed file: an unstaged deletion.
      for (const file of removed) rmSync(join(fx.dir, file));
      expectRun(run("agent-first", ["detect"], fx), 0, baseDetect(fx, "legacy: tools/CLAUDE.md"));
      expectRun(run("agent-first", ["check"], fx), 0, [C3_ALONE("tools/CLAUDE.md")]);
    });

    it("a .claude symlink, or a skills or agents symlink in a .claude folder, at any depth is reported with its target as read and never followed, wherever it points", () => {
      const outside = fixture({ git: false, files: { "CLAUDE.md": "rules\n" } });
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "shared/claude/CLAUDE.md": "rules\n",
          "node_modules/pkg/CLAUDE.md": "package rules\n",
        },
        links: {
          ".claude": "node_modules/pkg",
          "api/.claude": "../shared/claude",
          "old/.claude": "missing",
          "pkg/.claude/agents": "../../shared",
          "web/.CLAUDE": outside.dir,
        },
      });
      expectRun(run("agent-first", ["detect"], fx), 0, [
        fx.dir,
        "legacy: shared/claude/CLAUDE.md",
        "legacy link: .claude -> node_modules/pkg",
        "legacy link: api/.claude -> ../shared/claude",
        "legacy link: old/.claude -> missing",
        "legacy link: pkg/.claude/agents -> ../../shared",
        `legacy link: web/.CLAUDE -> ${outside.dir}`,
      ]);
      expectRun(run("agent-first", ["check"], fx), 2, [
        C3_CLAUDE_LINK(".claude", "node_modules/pkg"),
        C3_CLAUDE_LINK("api/.claude", "../shared/claude"),
        C3_CLAUDE_LINK("old/.claude", "missing"),
        C3_CLAUDE_LINK("web/.CLAUDE", outside.dir),
        C4_LINK("pkg/.claude/agents", "../../shared"),
        LINKS_BLOCK,
      ]);
    });

    it("CLAUDE.md, CLAUDE.local.md, and .claude count in any letter case, each path keeps its spelling on disk, a variant loads only where the exact name reaches it, and a folder name with a Unicode line separator is walked", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "Claude.md": "rules\n",
          "api/.Claude/CLAUDE.md": "rules\n",
          "docs/claude.MD": "rules\n",
          "shared/Claude.md": "rules\n",
          "tools/Claude.Local.md": "mine\n",
          "x\u2028y/CLAUDE.md": "rules\n",
        },
      });
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(
          fx,
          "legacy: Claude.md",
          "legacy: api/.Claude/CLAUDE.md",
          "legacy: docs/claude.MD",
          "legacy: shared/Claude.md",
          "legacy: x\u2028y/CLAUDE.md",
          "personal: tools/Claude.Local.md",
        ),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        variant("CLAUDE.md", "Claude.md", C3_NEXT_TO("Claude.md")),
        variant(
          ".claude/CLAUDE.md",
          "api/.Claude/CLAUDE.md",
          C3_CLAUDE_FOLDER("api/.Claude/CLAUDE.md"),
        ),
        variant("CLAUDE.md", "docs/claude.MD", C3_ALONE("docs/claude.MD")),
        variant("CLAUDE.md", "shared/Claude.md", C3_ALONE("shared/Claude.md")),
        C3_PERSONAL("tools/Claude.Local.md"),
        C3_ALONE("x\u2028y/CLAUDE.md"),
      ]);
    });

    it.skipIf(!CASE_SENSITIVE_NAMES)(
      "C3 a CLAUDE.md or .claude/CLAUDE.md case variant beside the exact name is still found, but only the exact name loads",
      () => {
        // Byte order, as detect and check print them.
        const variants = [
          "CLAUDE.md",
          "api/.Claude/CLAUDE.md",
          "api/.claude/CLAUDE.md",
          "api/.claude/claude.md",
          "claude.md",
        ];
        const fx = fixture({
          ...BASE,
          files: {
            ...BASE_FILES,
            ...Object.fromEntries(variants.map((file) => [file, "rules\n"])),
          },
        });
        expectRun(
          run("agent-first", ["detect"], fx),
          0,
          baseDetect(fx, ...variants.map((file) => `legacy: ${file}`)),
        );
        expectRun(run("agent-first", ["check"], fx), 0, [
          C3_NEXT_TO("CLAUDE.md"),
          C3_CASE(".claude/CLAUDE.md", "api/.Claude/CLAUDE.md"),
          C3_CLAUDE_FOLDER("api/.claude/CLAUDE.md"),
          C3_CASE(".claude/CLAUDE.md", "api/.claude/claude.md"),
          C3_CASE("CLAUDE.md", "claude.md"),
        ]);
      },
    );

    it("C3 a CLAUDE.md or .claude/CLAUDE.md that omp's exact lookup cannot open as a file is listed but not loaded: a dangling link or a link to a folder", () => {
      const fx = fixture({
        ...BASE,
        dirs: ["lib"],
        links: {
          "CLAUDE.md": "gone.md",
          ".claude/CLAUDE.md": "../gone.md",
          "api/.claude/CLAUDE.md": "../../lib",
          "docs/Claude.md": "gone.md",
        },
      });
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(
          fx,
          "legacy: .claude/CLAUDE.md",
          "legacy: CLAUDE.md",
          "legacy: api/.claude/CLAUDE.md",
          "legacy: docs/Claude.md",
        ),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        C3_NO_FILE(".claude/CLAUDE.md", ".claude/CLAUDE.md"),
        C3_NO_FILE("CLAUDE.md", "CLAUDE.md"),
        C3_NO_FILE(".claude/CLAUDE.md", "api/.claude/CLAUDE.md"),
        variant("CLAUDE.md", "docs/Claude.md", C3_NO_FILE("CLAUDE.md", "docs/Claude.md")),
      ]);
    });

    it("a newline, a quote, a backslash, or ` -> ` in a legacy path or link target is printed as a JSON string, so each record stays on one line", () => {
      const linked = fixture({ ...BASE, links: { "a\nb/.claude": "x -> y\nz" } });
      const link = JSON.stringify("a\nb/.claude");
      const target = JSON.stringify("x -> y\nz");
      expectRun(run("agent-first", ["detect"], linked), 0, [
        linked.dir,
        `legacy link: ${link} -> ${target}`,
      ]);
      expectRun(run("agent-first", ["check"], linked), 2, [
        C3_CLAUDE_LINK(link, target),
        LINKS_BLOCK,
      ]);

      const files = ["n\nm/CLAUDE.md", 'q"/CLAUDE.md', "s\\t/CLAUDE.local.md"];
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, ...Object.fromEntries(files.map((file) => [file, "rules\n"])) },
      });
      const [newline = "", quote = "", backslash = ""] = files.map((file) => JSON.stringify(file));
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(fx, `legacy: ${newline}`, `legacy: ${quote}`, `personal: ${backslash}`),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        C3_ALONE(newline),
        C3_ALONE(quote),
        C3_PERSONAL(backslash),
      ]);
    });

    it("a newline, a quote, or a backslash in a node, a legacy .claude entry, or a .claude/skills entry is printed as a JSON string in detect and check, so each record stays on one line", () => {
      const node = "n\nm/AGENTS.md";
      const agent = ".claude/agents/r\nv.md";
      const other = '.claude/q"x.json';
      const entry = ".claude/skills/s\\k";
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          // Over the 500-line node limit, so C8 prints the node path too.
          [node]: `${STALE}${"x\n".repeat(501)}`,
          [agent]: "---\nname: rv\n---\n",
          [other]: "{}\n",
          [`${entry}/SKILL.md`]: TEST_SKILL,
        },
      });
      const [nodeField = "", agentField = "", otherField = "", entryField = ""] = [
        node,
        agent,
        other,
        entry,
      ].map((field) => JSON.stringify(field));
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(
          fx,
          "legacy skills: .claude/skills",
          `legacy agents: ${agentField}`,
          `legacy other: ${otherField}`,
          `node: ${nodeField}`,
          `not-a-symlink: ${entryField}`,
        ),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        C2_UNROUTED(nodeField),
        C4(entryField),
        C4(agentField),
        C4_OTHER(otherField),
        `FINDING C8 over the 500-line kit policy: ${nodeField} (502 lines)`,
      ]);
    });

    it("C3 a CLAUDE.md or .claude/CLAUDE.md link to the AGENTS.md of its folder; a link to another AGENTS.md is no such link", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "AGENTS.md": routed("docs/AGENTS.md"), "docs/AGENTS.md": STALE },
        links: {
          "CLAUDE.md": "AGENTS.md",
          ".claude/CLAUDE.md": "../AGENTS.md",
          "docs/CLAUDE.md": "../AGENTS.md",
        },
      });
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(
          fx,
          "legacy: .claude/CLAUDE.md",
          "legacy: CLAUDE.md",
          "legacy: docs/CLAUDE.md",
          "node: docs/AGENTS.md",
        ),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        C3_LINK(".claude/CLAUDE.md"),
        C3_LINK("CLAUDE.md"),
        C3_NEXT_TO("docs/CLAUDE.md"),
      ]);
    });

    // Removing such a CLAUDE.md would leave the AGENTS.md that links to it dangling.
    it("C3 a CLAUDE.md or .claude/CLAUDE.md that the AGENTS.md of its folder links to is no link to that AGENTS.md", () => {
      const noAgents = { ...BASE_FILES, "AGENTS.md": undefined };
      const cases: ReadonlyArray<{
        readonly files: Readonly<Record<string, string | undefined>>;
        readonly links: Readonly<Record<string, string>>;
        readonly legacy: string;
        readonly c3: (file: string) => string;
      }> = [
        {
          files: { ...noAgents, "rules.md": ROOT_AGENTS },
          links: { "AGENTS.md": "CLAUDE.md", "CLAUDE.md": "rules.md" },
          legacy: "CLAUDE.md",
          c3: C3_NEXT_TO,
        },
        {
          files: { ...noAgents, "CLAUDE.md": ROOT_AGENTS },
          links: { "AGENTS.md": "CLAUDE.md" },
          legacy: "CLAUDE.md",
          c3: C3_NEXT_TO,
        },
        {
          files: { ...noAgents, "rules.md": ROOT_AGENTS },
          links: { "AGENTS.md": ".claude/CLAUDE.md", ".claude/CLAUDE.md": "../rules.md" },
          legacy: ".claude/CLAUDE.md",
          c3: C3_CLAUDE_FOLDER,
        },
      ];
      for (const { files, links, legacy, c3 } of cases) {
        const fx = fixture({ git: true, files, links });
        expectRun(run("agent-first", ["detect"], fx), 0, baseDetect(fx, `legacy: ${legacy}`));
        expectRun(run("agent-first", ["check"], fx), 0, [c3(legacy)]);
      }
    });

    // Each hop resolves against the real folder of its link, as the kernel resolves it, not against the path as written.
    it("C3 an absolute link through a symlinked folder to the AGENTS.md of its folder is a link to it", () => {
      const fx = fixture({ ...BASE, links: { alias: "." } });
      symlinkSync(join(fx.dir, "alias", "AGENTS.md"), join(fx.dir, "CLAUDE.md"));
      expectRun(run("agent-first", ["detect"], fx), 0, baseDetect(fx, "legacy: CLAUDE.md"));
      expectRun(run("agent-first", ["check"], fx), 0, [C3_LINK("CLAUDE.md")]);
    });

    // `alias` is a symlink to nested/sub, so the kernel reads `alias/..` as nested: both links reach nested/AGENTS.md,
    // not the root AGENTS.md that a lexical `..` gives.
    it("C3 a CLAUDE.md or .claude/CLAUDE.md link through alias/.. that reaches another AGENTS.md is no link", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "nested/AGENTS.md": STALE },
        dirs: ["nested/sub"],
        links: {
          alias: "nested/sub",
          "CLAUDE.md": "alias/../AGENTS.md",
          ".claude/CLAUDE.md": "../alias/../AGENTS.md",
        },
      });
      const lines = ["legacy: .claude/CLAUDE.md", "legacy: CLAUDE.md"];
      expectRun(
        run("agent-first", ["detect"], fx),
        0,
        baseDetect(fx, ...lines, "node: nested/AGENTS.md"),
      );
      expectRun(run("agent-first", ["check"], fx), 0, [
        C2_UNROUTED("nested/AGENTS.md"),
        C3_CLAUDE_FOLDER(".claude/CLAUDE.md"),
        C3_NEXT_TO("CLAUDE.md"),
      ]);
    });

    it("C3 a chain of two links from a CLAUDE.md to the AGENTS.md of its folder is a link to it", () => {
      const fx = fixture({ ...BASE, links: { "CLAUDE.md": "x.md", "x.md": "AGENTS.md" } });
      expectRun(run("agent-first", ["detect"], fx), 0, baseDetect(fx, "legacy: CLAUDE.md"));
      expectRun(run("agent-first", ["check"], fx), 0, [C3_LINK("CLAUDE.md")]);
    });

    // A CLAUDE.md and an AGENTS.md that link to each other make a loop: the AGENTS.md is no file, so there is no link.
    it("C3 a CLAUDE.md in a loop with the AGENTS.md of its folder is no link to it", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "AGENTS.md": undefined },
        links: { "CLAUDE.md": "AGENTS.md", "AGENTS.md": "CLAUDE.md" },
      });
      expectRun(run("agent-first", ["detect"], fx), 0, [
        fx.dir,
        "root AGENTS.md: missing",
        ".agents/skills: present",
        "legacy: CLAUDE.md",
        PR_FILE,
        "verify skill: present",
      ]);
      // The check cannot read the AGENTS.md (ELOOP), so it also prints ERROR lines of other checks and exits 2.
      const cannotRead = (file: string): string =>
        `agent-docs: cannot read ${file} (ELOOP); make it readable and run the check again\n`;
      expectRun(
        run("agent-first", ["check"], fx),
        2,
        [
          "FAIL C1 root AGENTS.md missing",
          `ERROR C2 cannot read ${join(fx.dir, "AGENTS.md")}`,
          C3_NO_FILE("CLAUDE.md", "CLAUDE.md"),
          "ERROR C5 cannot read AGENTS.md",
          "ERROR C7 cannot read AGENTS.md",
          "ERROR C8 cannot read AGENTS.md",
        ],
        `${cannotRead(join(fx.dir, "AGENTS.md"))}${cannotRead("AGENTS.md").repeat(3)}`,
      );
    });
  },
);
