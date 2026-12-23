import { spawnSync } from "node:child_process";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { describe, expect, it, vi } from "vitest";

import { repositoryListings, runAgentFirst } from "../../../src/agentDocs/agentFirstCheck";
import { AgentDocsFiles, AgentDocsGit } from "../../../src/agentDocs/services";
import { durableDocScan } from "../../../src/agentDocs/durableDocs";
import { byteOrder } from "../../../src/agentDocs/shared";

import {
  AGENT_DOCS_HOST_SUPPORTED,
  BASE,
  BASE_FILES,
  C1,
  C10_ERROR,
  C10_NONE,
  C3_ALONE,
  C3_CLAUDE_FOLDER,
  C3_LINK,
  C3_NEXT_TO,
  C3_PERSONAL,
  C4,
  C9_NO_SKILL,
  IS_ROOT,
  MARKED_SKILL,
  MARKS,
  NON_GIT,
  PR_ERROR,
  ROOT_AGENTS,
  STALE,
  VERIFY_SKILL,
  expectRun,
  expectUsage,
  fixture,
  routed,
  run,
  skill,
  withBunMarkdown,
} from "../../lib/agentDocs/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const NOT_A_REPOSITORY = "fatal: not a git repository (or any of the parent directories): .git\n";

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "agent-first detect",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("prints the Step 0 lines with the legacy skills, agents, and settings lines, an ignored nested CLAUDE.md, and no .claude/skills or verify link line, from the root and from a subfolder", () => {
      const fx = fixture({
        git: true,
        files: {
          "AGENTS.md": ROOT_AGENTS,
          ".gitignore": "CLAUDE.local.md\ngen/\n",
          "CLAUDE.md": "@AGENTS.md\n",
          ".claude/CLAUDE.md": "Use the review agent.\n",
          ".claude/agents/review.md": "---\nname: review\n---\n",
          ".claude/agents/locked.md": "---\nname: locked\n---\n",
          ".claude/agents/notes.txt": "not an agent\n",
          ".claude/settings.json": "{}\n",
          ".claude/settings.local.json": "{}\n",
          "CLAUDE.local.md": "my notes\n",
          "api/AGENTS.md": STALE,
          "api/CLAUDE.md": "@AGENTS.md\n",
          "gen/AGENTS.md": STALE,
          "gen/CLAUDE.md": "generated\n",
          ".agents/skills/verify/SKILL.md": VERIFY_SKILL,
          ".claude/skills/local/SKILL.md": skill("local", '"Use when testing."'),
          ".github/pull_request_template.md": "## Checklist\n",
        },
        links: { ".claude/skills/verify": "../../.agents/skills/verify" },
      });
      const lines = [
        fx.dir,
        "root AGENTS.md: present",
        ".agents/skills: present",
        "legacy skills: .claude/skills",
        "legacy agents: .claude/agents/locked.md",
        "legacy agents: .claude/agents/review.md",
        "legacy settings: .claude/settings.json",
        "legacy settings: .claude/settings.local.json",
        "legacy: .claude/CLAUDE.md",
        "legacy: CLAUDE.md",
        "legacy: api/CLAUDE.md",
        "legacy: gen/CLAUDE.md",
        "personal: CLAUDE.local.md",
        "node: api/AGENTS.md",
        "not-a-symlink: .claude/skills/local",
        "pull-request template: .github/pull_request_template.md (file)",
        "verify skill: present",
      ];
      expectRun(run("agent-first", ["detect"], fx), 0, lines);
      expectRun(run("agent-first", ["detect"], fx, "api"), 0, lines);
    });

    it("an empty repository", () => {
      const fx = fixture({ git: true });
      expectRun(run("agent-first", ["detect"], fx), 0, [
        fx.dir,
        "root AGENTS.md: missing",
        ".agents/skills: missing",
        "pull-request template: none",
        "verify skill: missing",
      ]);
    });

    it("outside git walks the tree and prints the pull-request ERROR line", () => {
      const fx = fixture(NON_GIT);
      // (c) the find replacement of Step 0 with the agent-first-setup prune set (.git, node_modules, vendor),
      // without the `./` prefix of find; the legacy context walk prunes only .git and node_modules, as the legacy
      // context gate does; (b) exit 2 for the ERROR line.
      expectRun(
        run("agent-first", ["detect"], fx),
        2,
        [
          fx.dir,
          "root AGENTS.md: present",
          ".agents/skills: missing",
          "legacy: CLAUDE.md",
          "legacy: dist/CLAUDE.md",
          "legacy: vendor/CLAUDE.md",
          "personal: CLAUDE.local.md",
          "personal: vendor/CLAUDE.local.md",
          "node: sub/AGENTS.md",
          PR_ERROR,
          "verify skill: missing",
        ],
        NOT_A_REPOSITORY,
      );
    });
  },
);

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "agent-first check",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("an agent-first repository prints nothing, also when started in a subfolder", () => {
      const fx = fixture(BASE);
      expectRun(run("agent-first", ["check"], fx), 0, []);
      expectRun(run("agent-first", ["check"], fx, ".github"), 0, []);
    });

    it("memoizes agentsDocs within a listing and refreshes on a new listing", async () => {
      const fx = fixture({ git: false, files: { "old/AGENTS.md": STALE } });
      let statCalls = 0;
      const counted = Layer.mergeAll(
        AgentDocsGit.layer,
        Layer.effect(
          AgentDocsFiles,
          Effect.gen(function* () {
            const files = yield* AgentDocsFiles;
            return AgentDocsFiles.of({
              ...files,
              stat: (file) => {
                statCalls += 1;
                return files.stat(file);
              },
            });
          }),
        ).pipe(Layer.provide(AgentDocsFiles.layer)),
      );
      const discover = () => repositoryListings({ root: fx.dir, inGit: false });
      const current = discover();
      const paths = await Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* current.nodes;
          const docs = yield* current.agentsDocs;
          renameSync(join(fx.dir, "old"), join(fx.dir, "new"));
          return [first, docs, yield* current.nodes, yield* discover().nodes];
        }).pipe(Effect.provide(counted)),
      );
      expect(paths).toEqual([
        ["old/AGENTS.md"],
        ["old/AGENTS.md"],
        ["old/AGENTS.md"],
        ["new/AGENTS.md"],
      ]);
      expect(statCalls).toBe(2);
    });

    it("recomputes agentsDocs when uncached gitFiles returns a new tracked list", async () => {
      const fx = fixture({
        git: false,
        files: {
          "first/AGENTS.md": STALE,
          "second/AGENTS.md": STALE,
        },
      });
      const responses = ["first/AGENTS.md\0", "second/AGENTS.md\0"];
      let calls = 0;
      const gitLayer = Layer.succeed(
        AgentDocsGit,
        AgentDocsGit.of({
          run: () => {
            const stdout = responses[calls] ?? "";
            calls += 1;
            return Effect.succeed({
              status: 0,
              signal: null,
              stdout,
              stderr: "warning: unreadable ignore file\n",
              error: undefined,
            });
          },
        }),
      );
      const layer = Layer.mergeAll(gitLayer, AgentDocsFiles.layer);
      const listing = repositoryListings({ root: fx.dir, inGit: true });
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const first = yield* listing.agentsDocs;
            const second = yield* listing.agentsDocs;
            return [first, second];
          }).pipe(Effect.provide(layer)),
        );
        expect(result).toEqual([["first/AGENTS.md"], ["second/AGENTS.md"]]);
        expect(calls).toBe(2);
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it.skipIf(IS_ROOT)("keeps Git warnings from each successful listing", () => {
      const fx = fixture({
        git: true,
        files: { ...BASE_FILES, ".gitignore": "" },
        modes: { ".gitignore": 0o000 },
      });
      const listing = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], {
        cwd: fx.dir,
        env: fx.env,
        encoding: "utf8",
      });
      expect(listing.status).toBe(0);
      expect(listing.stderr).toContain(".gitignore");
      expectRun(run("agent-first", ["check"], fx), 0, [], listing.stderr.repeat(5));
    });

    it("C1 a missing root AGENTS.md, and one that names no test or lint command", () => {
      expectRun(run("agent-first", ["check"], fixture({ git: true })), 0, [
        "FAIL C1 root AGENTS.md missing",
        C9_NO_SKILL,
        C10_NONE,
      ]);
      const words = fixture({
        ...BASE,
        files: { ...BASE_FILES, "AGENTS.md": "# Repo\n\nRun make build.\n" },
      });
      expectRun(run("agent-first", ["check"], words), 0, [C1("test"), C1("lint")]);
      const parts = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": `# Repo\n\nThe builder tests each linter.\n\n${STALE}`,
        },
      });
      // `grep -w`: a kind inside a longer word names no command.
      expectRun(run("agent-first", ["check"], parts), 0, [C1("build"), C1("test"), C1("lint")]);
    });

    it("does not collapse .. across missing directories or symlinks in the read cache", () => {
      const deadParentRoute = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": routed("missing/../AGENTS.md"),
        },
      });
      expectRun(run("agent-first", ["check"], deadParentRoute), 0, [
        "FAIL C2 dead route in root table: missing/../AGENTS.md",
      ]);

      const c5RealFirst = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "README.md": "hello\n",
          "AGENTS.md": `${ROOT_AGENTS}\nSee README.md:3 first.\nSee old/../README.md:3 second.\n`,
        },
      });
      expectRun(run("agent-first", ["check"], c5RealFirst), 0, [
        "FINDING C5 line-anchor AGENTS.md:7 (README.md exists)",
      ]);

      const c5MissingFirst = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "README.md": "hello\n",
          "AGENTS.md": `${ROOT_AGENTS}\nSee old/../README.md:3 first.\nSee README.md:3 second.\n`,
        },
      });
      expectRun(run("agent-first", ["check"], c5MissingFirst), 0, [
        "FINDING C5 line-anchor AGENTS.md:8 (README.md exists)",
      ]);

      const c7Symlink = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "t.md": "one\n",
          "sub/t.md": "a\nb\nc\n",
          "AGENTS.md": `${ROOT_AGENTS}\nRead @t.md first.\nRead @link/../t.md second.\nRead @absent/../t.md third.\n`,
        },
        dirs: ["sub/dir", "empty/dir"],
        links: { link: "sub/dir", absent: "empty/dir" },
      });
      expectRun(run("agent-first", ["check"], c7Symlink), 0, [
        "FINDING C7 eager import AGENTS.md:7: @t.md (./t.md, 1 lines, omp expands it when this file loads)",
        "FINDING C7 eager import AGENTS.md:8: @link/../t.md (./link/../t.md, 3 lines, omp expands it when this file loads)",
        "FINDING C7 eager import AGENTS.md:9: @absent/../t.md (no file at ./absent/../t.md)",
      ]);
    });

    it("byteOrder matches UTF-8 byte order across ASCII, BMP, and supplementary code points", () => {
      const samples = ["", "a", "Z", "é", "\uE000", "\uFFFF", "\u{1F600}", "a\u{1F600}", "a\uE000"];
      for (const a of samples) {
        for (const b of samples) {
          expect(Math.sign(byteOrder(a, b))).toBe(
            Math.sign(Buffer.compare(Buffer.from(a), Buffer.from(b))),
          );
        }
      }
      expect(byteOrder("\u{1F600}", "\uE000")).toBeGreaterThan(0);
    });

    it("C2 an unrouted node and a dead route; @ and ./ prefixes of a row are stripped", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": routed("api/AGENTS.md", "@./web/AGENTS.md", "gone/AGENTS.md"),
          "api/AGENTS.md": STALE,
          "web/AGENTS.md": STALE,
          "lib/AGENTS.md": STALE,
        },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FAIL C2 node not routed from root: lib/AGENTS.md",
        "FAIL C2 dead route in root table: gone/AGENTS.md",
      ]);
    });

    it("C2 counts only the rendered Context tree table: a row in a fence, an HTML comment, or another section routes nothing", () => {
      const fence =
        "```markdown\n| Node | Scope |\n|---|---|\n| `lib/AGENTS.md` | x |\n| `gone/AGENTS.md` | x |\n```\n";
      const comment = "<!--\n| Node | Scope |\n|---|---|\n| `web/AGENTS.md` | x |\n-->\n";
      const other = "## Examples\n\n| Node | Scope |\n|---|---|\n| `docs/AGENTS.md` | x |\n";
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": `${routed("api/AGENTS.md")}\n${fence}\n${comment}\n${other}`,
          "api/AGENTS.md": STALE,
          "docs/AGENTS.md": STALE,
          "lib/AGENTS.md": STALE,
          "web/AGENTS.md": STALE,
        },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FAIL C2 node not routed from root: docs/AGENTS.md",
        "FAIL C2 node not routed from root: lib/AGENTS.md",
        "FAIL C2 node not routed from root: web/AGENTS.md",
      ]);
      // A Context tree section inside a fence is no section, and the template header `Node | Governs` routes too.
      const fenced = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": `${ROOT_AGENTS}\n\`\`\`\n${routed("lib/AGENTS.md").slice(ROOT_AGENTS.length)}\`\`\`\n\n<!-- routing table -->\n## Context tree\n\n| Node | Governs |\n|---|---|\n| \`api/AGENTS.md\` | api |\n`,
          "api/AGENTS.md": STALE,
          "lib/AGENTS.md": STALE,
        },
      });
      expectRun(run("agent-first", ["check"], fenced), 0, [
        "FAIL C2 node not routed from root: lib/AGENTS.md",
      ]);
    });

    it("C2 and the node lines of detect skip a tracked node that the work tree no longer has, before its deletion is staged", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": routed("api/AGENTS.md"),
          "api/AGENTS.md": STALE,
          "old/AGENTS.md": STALE,
          "old skill/SKILL.md": skill("old", "Use when checking removed skills."),
          "empty/SKILL.md": "",
          "node_modules/lib/AGENTS.md": "We currently ship.\n",
          "node_modules/lib/SKILL.md": "",
          "node_modules/lib/skills/lib/references/notes.md": "We currently ship.\n",
        },
      });
      const add = spawnSync("git", ["add", "-A"], { cwd: fx.dir, env: fx.env, encoding: "utf8" });
      expect(add.status, `git add: ${add.stderr}`).toBe(0);
      // The refresh removes the node and its row; the index still lists the node.
      rmSync(join(fx.dir, "old/AGENTS.md"));
      renameSync(join(fx.dir, "old skill/SKILL.md"), join(fx.dir, "old skill/disabled.md"));
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FINDING C5 time-relative node_modules/lib/skills/lib/references/notes.md:1",
        "FAIL C6 description does not start with 'Use when': empty/SKILL.md",
        "FAIL C6 description does not start with 'Use when': node_modules/lib/SKILL.md",
      ]);
      expectRun(run("agent-first", ["detect"], fx), 0, [
        fx.dir,
        "root AGENTS.md: present",
        ".agents/skills: present",
        "node: api/AGENTS.md",
        "pull-request template: .github/pull_request_template.md (file)",
        "verify skill: present",
      ]);
    });

    it("C3 a CLAUDE.md next to an AGENTS.md and each .claude/CLAUDE.md fail, a lone CLAUDE.md and a CLAUDE.local.md are findings, an ignored one counts, and no node is hidden", () => {
      const fx = fixture({
        git: true,
        files: {
          ...BASE_FILES,
          "AGENTS.md": routed(
            "api/AGENTS.md",
            "docs/AGENTS.md",
            "lib/AGENTS.md",
            "pkg/AGENTS.md",
            "web/AGENTS.md",
          ),
          ".gitignore": "CLAUDE.local.md\ngen/\n",
          "CLAUDE.md": "@AGENTS.md\n",
          ".claude/CLAUDE.md": "@../AGENTS.md\n\nUse the review agent.\n",
          "CLAUDE.local.md": "my notes\n",
          "gen/CLAUDE.md": "generated\n",
          "api/AGENTS.md": STALE,
          "api/.claude/CLAUDE.md": "@../AGENTS.md\n",
          "docs/AGENTS.md": STALE,
          "docs/CLAUDE.md": "# Docs rules\n",
          "lib/AGENTS.md": STALE,
          "pkg/AGENTS.md": STALE,
          "tools/CLAUDE.md": "# Tool rules\n",
          "web/AGENTS.md": STALE,
          "web/CLAUDE.md": "@AGENTS.md\n",
        },
        links: { "pkg/CLAUDE.md": "AGENTS.md" },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        C3_CLAUDE_FOLDER(".claude/CLAUDE.md"),
        C3_PERSONAL("CLAUDE.local.md"),
        C3_NEXT_TO("CLAUDE.md"),
        C3_CLAUDE_FOLDER("api/.claude/CLAUDE.md"),
        C3_NEXT_TO("docs/CLAUDE.md"),
        C3_ALONE("gen/CLAUDE.md"),
        C3_LINK("pkg/CLAUDE.md"),
        C3_ALONE("tools/CLAUDE.md"),
        C3_NEXT_TO("web/CLAUDE.md"),
      ]);
    });

    it("C4 a finding for each .claude/skills entry (link or folder, broken or not), each .claude/agents/*.md file, and each settings file; dot names are skipped", () => {
      const fx = fixture({
        git: true,
        files: {
          ...BASE_FILES,
          ".claude/skills/local/SKILL.md": skill("local", '"Use when testing."'),
          "ext/skill/SKILL.md": skill("skill", '"Use when testing."'),
          ".claude/agents/review.md": "---\nname: review\n---\n",
          ".claude/agents/notes.txt": "not an agent\n",
          ".claude/settings.json": "{}\n",
          ".claude/settings.local.json": "{}\n",
        },
        links: {
          ".claude/skills/verify": "../../.agents/skills/verify",
          ".claude/skills/ext": "../../ext/skill",
          ".claude/skills/gone": "../../.agents/skills/gone",
        },
        dirs: [".claude/skills/.hidden"],
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        C4(".claude/skills/ext"),
        C4(".claude/skills/gone"),
        C4(".claude/skills/local"),
        C4(".claude/skills/verify"),
        C4(".claude/agents/review.md"),
        C4(".claude/settings.json"),
        C4(".claude/settings.local.json"),
      ]);
    });

    it("C5 time, count, and anchor findings outside fences, URLs, spans, and quotes; a node without the stale line is no finding", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": `${routed("lib/AGENTS.md")}
We currently ship one tool.
The kit has 12 skills.
The kit has 12 skills (verify: ls .agents/skills | wc -l).
The word \`currently\` sits in a code span.
"It now has 3 files" is a quoted example.
Step 3 files are listed below.
See https://example.com/recently for news.
See src/app.ts:10 for the entry.
See \`src/app.ts:12\` in a code span.
See demo/fake.ts:3 for a fictional path.

\`\`\`text
recently 4 tests
\`\`\`
“We currently ship 3 files” in curly quotes.
`,
          "src/app.ts": "export {};\n",
          "lib/AGENTS.md": "# Lib\n",
          ".agents/skills/demo/SKILL.md": skill("demo", '"Use when demoing."'),
          ".agents/skills/demo/references/notes.md": "See ../SKILL.md:2 for the header.\n",
        },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FINDING C5 line-anchor .agents/skills/demo/references/notes.md:1 (../SKILL.md exists)",
        "FINDING C5 time-relative AGENTS.md:13",
        "FINDING C5 bare-count AGENTS.md:14",
        "FINDING C5 line-anchor AGENTS.md:20 (src/app.ts exists)",
        "FINDING C5 line-anchor AGENTS.md:21 (src/app.ts exists)",
      ]);
    });

    it("C6 descriptions, block scalars included; C7 eager imports; C8 node size", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": `${routed("lib/AGENTS.md")}
Read @docs/guide.md first.
Then read @missing.md too.
The row \`@docs/guide.md\` is a code span.
`,
          "docs/guide.md": "one\ntwo\n",
          "lib/AGENTS.md": `${STALE}${"x\n".repeat(500)}`,
          ".agents/skills/plain/SKILL.md": skill("plain", "Does a thing."),
          ".agents/skills/folded/SKILL.md": skill("folded", ">-\n  Use when folding text."),
          ".agents/skills/literal/SKILL.md": skill("literal", "|\n  Lists things."),
          ".agents/skills/quoted/SKILL.md": skill("quoted", "'Use when quoting.'"),
        },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FAIL C6 description does not start with 'Use when': .agents/skills/literal/SKILL.md",
        "FAIL C6 description does not start with 'Use when': .agents/skills/plain/SKILL.md",
        "FINDING C7 eager import AGENTS.md:13: @docs/guide.md (./docs/guide.md, 2 lines, omp expands it when this file loads)",
        "FINDING C7 eager import AGENTS.md:14: @missing.md (no file at ./missing.md)",
        "FINDING C8 over the 500-line kit policy: lib/AGENTS.md (501 lines)",
      ]);
    });

    it("C7 imports from the home folder and from absolute paths", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "home/notes.md": "one\n", "abs/target.md": "a\nb\nc\n" },
      });
      const home = join(fx.dir, "home");
      fx.env["HOME"] = home;
      const absolute = join(fx.dir, "abs/target.md");
      const missing = "/nonexistent-agent-docs/x.md";
      const imports = `Read @~/notes.md first.\nRead @${absolute} next.\nRead @${missing} last.\n`;
      writeFileSync(join(fx.dir, "AGENTS.md"), `${ROOT_AGENTS}${imports}`);
      expectRun(run("agent-first", ["check"], fx), 0, [
        `FINDING C7 eager import AGENTS.md:6: @~/notes.md (${home}/notes.md, 1 lines, omp expands it when this file loads)`,
        `FINDING C7 eager import AGENTS.md:7: @${absolute} (${absolute}, 3 lines, omp expands it when this file loads)`,
        `FINDING C7 eager import AGENTS.md:8: @${missing} (no file at ${missing})`,
      ]);
    });

    it("C9 a missing skill and unverified commands", () => {
      const noSkill = fixture({
        git: true,
        files: { ...BASE_FILES, ".agents/skills/verify/SKILL.md": undefined },
      });
      expectRun(run("agent-first", ["check"], noSkill), 0, [C9_NO_SKILL]);
      const marked = fixture({
        ...BASE,
        files: { ...BASE_FILES, ".agents/skills/verify/SKILL.md": MARKED_SKILL },
      });
      expectRun(
        run("agent-first", ["check"], marked),
        0,
        MARKS.map(
          (m) =>
            `FAIL C9 unverified command (rerun every command in Step 2b): .agents/skills/verify/SKILL.md:${m}`,
        ),
      );
    });

    it.skipIf(IS_ROOT)(
      "C9 an unreadable skill prints the ERROR line, and C5 and C6 cannot read it either",
      () => {
        const fx = fixture({ ...BASE, modes: { ".agents/skills/verify/SKILL.md": 0o000 } });
        // (b) the old block printed the C9 line and exited 0; (f) it read the skill as empty for C5 and C6, and printed
        // `FAIL C6 description does not start with 'Use when'` for it.
        // C5 and C6 read the skill through agent-docs, C9 through verify-skill.
        const cannotRead =
          "agent-docs: cannot read .agents/skills/verify/SKILL.md (EACCES); make it readable and run the check again\n";
        const verifyCannotRead =
          "verify-skill: cannot read .agents/skills/verify/SKILL.md (EACCES); make it readable and run detect again\n";
        expectRun(
          run("agent-first", ["check"], fx),
          2,
          [
            "ERROR C5 cannot read .agents/skills/verify/SKILL.md",
            "ERROR C6 cannot read .agents/skills/verify/SKILL.md",
            "ERROR C9 cannot read .agents/skills/verify/SKILL.md",
          ],
          `${cannotRead}${cannotRead}${verifyCannotRead}`,
        );
      },
    );

    it("C10 each unusable entry, and no usable template", () => {
      const broken = fixture({
        git: true,
        files: { ...BASE_FILES, ".github/pull_request_template.md": undefined },
        links: { ".github/pull_request_template.md": "missing.md" },
      });
      expectRun(run("agent-first", ["check"], broken), 0, [
        "FINDING C10 unusable pull-request template: .github/pull_request_template.md (broken symlink)",
        C10_NONE,
      ]);
      const unusable = fixture({ ...BASE, dirs: ["docs/PULL_REQUEST_TEMPLATE"] });
      expectRun(run("agent-first", ["check"], unusable), 0, [
        "FINDING C10 unusable pull-request template: docs/PULL_REQUEST_TEMPLATE (folder without a .md or .txt file)",
      ]);
    });

    it("an AGENTS.md under node_modules is no node for detect or C2 to C8", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "node_modules/pkg/AGENTS.md": "We currently ship.\n" },
      });
      // (a) the old block printed `FAIL C2 node not routed from root: node_modules/pkg/AGENTS.md`,
      // `FINDING C5 time-relative node_modules/pkg/AGENTS.md:1`, and `FINDING C5 no stale-tolerance line: node_modules/pkg/AGENTS.md`.
      expectRun(run("agent-first", ["detect"], fx), 0, [
        fx.dir,
        "root AGENTS.md: present",
        ".agents/skills: present",
        "pull-request template: .github/pull_request_template.md (file)",
        "verify skill: present",
      ]);
      expectRun(run("agent-first", ["check"], fx), 0, []);
    });

    it("outside git walks the tree and prints the C10 ERROR line; an unknown command is a usage error", () => {
      const fx = fixture({
        git: false,
        files: {
          "AGENTS.md": ROOT_AGENTS,
          "dist/CLAUDE.md": "built\n",
          "line\nbreak/AGENTS.md": `${STALE}Read @missing.md now.\n`,
          "vendor/CLAUDE.md": "vendored\n",
          "node_modules/pkg/AGENTS.md": "We currently ship.\n",
        },
      });
      // (c) ls_repo replaced by a walk with the agent-first-setup prune set; the legacy context walk keeps vendor/;
      // (b) exit 2 for the ERROR line.
      expectRun(
        run("agent-first", ["check"], fx),
        2,
        [
          'FAIL C2 node not routed from root: "line\\nbreak/AGENTS.md"',
          C3_ALONE("dist/CLAUDE.md"),
          C3_ALONE("vendor/CLAUDE.md"),
          'FINDING C7 eager import "line\\nbreak/AGENTS.md":2: @missing.md (no file at "line\\nbreak/missing.md")',
          C9_NO_SKILL,
          C10_ERROR,
        ],
        NOT_A_REPOSITORY,
      );
      expectUsage(run("agent-first", ["bogus"], fx), "agent-first");
    });

    it("C5 strips curly-quoted text containing UTF-8 punctuation sharing E2/80 bytes and stays linear on unmatched curly quotes", async () => {
      const quoted = [
        "\u201CIt\u2019s currently 3 files\u201D",
        "\u201CWe currently ship \u2014 3 files\u201D",
        "\u201CWe currently ship \u2013 3 files\u201D",
        "\u201CWe currently\u2026 3 files\u201D",
        "\u201C\u2018currently\u2019 3 files\u201D",
        "\u201Ccurrently \u2022 3 files\u201D",
        "\u201CIt\u2019s currently ok\u201D and recently shipped.",
        '"unmatched \u201Ccurrently\u201D ok.',
        '\u201Cunmatched "currently" ok.',
        'word"quoted"currently shipped.',
        `${"\u201C".repeat(40_000)} "currently" ok.`,
        `${"\u201C".repeat(40_000)} currently shipped.`,
      ].join("\n");
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": `${ROOT_AGENTS}\n${quoted}\n`,
        },
      });
      const start = performance.now();
      const scanned = await Effect.runPromise(
        durableDocScan([join(fx.dir, "AGENTS.md")], {
          findingLabel: "FINDING C5",
          errorLabel: "C5",
        }).pipe(Effect.provide(AgentDocsFiles.layer)),
      );
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(1_000);
      expect(scanned).toEqual([
        `FINDING C5 time-relative ${join(fx.dir, "AGENTS.md")}:13`,
        `FINDING C5 time-relative ${join(fx.dir, "AGENTS.md")}:16`,
        `FINDING C5 time-relative ${join(fx.dir, "AGENTS.md")}:18`,
      ]);
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FINDING C5 time-relative AGENTS.md:13",
        "FINDING C5 time-relative AGENTS.md:16",
        "FINDING C5 time-relative AGENTS.md:18",
      ]);
    });

    it("C6 ignores body description lines after closing frontmatter fence and allows block-scalar comments", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          ".agents/skills/body-only/SKILL.md":
            "---\nname: body-only\n---\n\ndescription: Use when pretending.\n",
          ".agents/skills/empty-block/SKILL.md":
            "---\nname: empty-block\ndescription: |\n---\n\nUse when body follows empty block.\n",
          ".agents/skills/comment-literal/SKILL.md": skill(
            "comment-literal",
            "| # note\n  Use when literal block has a comment.",
          ),
          ".agents/skills/comment-folded/SKILL.md": skill(
            "comment-folded",
            ">- # note\n  Use when folded block has a comment.",
          ),
          ".agents/skills/comment-bad/SKILL.md": skill(
            "comment-bad",
            "| # note\n  Does not start right.",
          ),
        },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        "FAIL C6 description does not start with 'Use when': .agents/skills/body-only/SKILL.md",
        "FAIL C6 description does not start with 'Use when': .agents/skills/comment-bad/SKILL.md",
        "FAIL C6 description does not start with 'Use when': .agents/skills/empty-block/SKILL.md",
      ]);
    });

    it("C7 treats @~/... as unresolved when HOME is unset or empty instead of checking /...", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "note.md": "exists at root-relative path\n",
        },
      });
      const rootRelative = join(fx.dir, "note.md").replace(/^\/+/u, "");
      writeFileSync(join(fx.dir, "AGENTS.md"), `${ROOT_AGENTS}Read @~/${rootRelative} first.\n`);
      delete fx.env["HOME"];
      expectRun(run("agent-first", ["check"], fx), 0, [
        `FINDING C7 eager import AGENTS.md:6: @~/${rootRelative} (no file at ~/${rootRelative})`,
      ]);
      fx.env["HOME"] = "";
      expectRun(run("agent-first", ["check"], fx), 0, [
        `FINDING C7 eager import AGENTS.md:6: @~/${rootRelative} (no file at ~/${rootRelative})`,
      ]);
    });

    it("restores the working directory in runAgentFirst on both success and failure", async () => {
      const fx = fixture({ ...BASE, dirs: ["sub"] });
      const subDir = join(fx.dir, "sub");
      const changes: Array<string> = [];
      const originalCwd = process.cwd();
      try {
        process.chdir(subDir);
        const trackingFiles = Layer.effect(
          AgentDocsFiles,
          Effect.gen(function* () {
            const files = yield* AgentDocsFiles;
            return AgentDocsFiles.of({
              ...files,
              changeFolder: (folder) =>
                files.changeFolder(folder).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      changes.push(folder);
                    }),
                  ),
                ),
            });
          }),
        ).pipe(Layer.provide(AgentDocsFiles.layer));
        const baseLayer = Layer.mergeAll(AgentDocsGit.layer, trackingFiles);
        await withBunMarkdown(() =>
          Effect.runPromise(runAgentFirst(["check"]).pipe(Effect.provide(baseLayer))),
        );
        expect(changes).toEqual([fx.dir, subDir]);
        expect(process.cwd()).toBe(subDir);

        changes.length = 0;
        const failingLayer = Layer.mergeAll(
          Layer.succeed(
            AgentDocsGit,
            AgentDocsGit.of({
              run: (args) =>
                args[0] === "rev-parse"
                  ? Effect.succeed({
                      status: 0,
                      signal: null,
                      stdout: `${fx.dir}\n`,
                      stderr: "",
                      error: undefined,
                    })
                  : Effect.die(new Error("boom")),
            }),
          ),
          trackingFiles,
        );
        await expect(
          withBunMarkdown(() =>
            Effect.runPromise(runAgentFirst(["check"]).pipe(Effect.provide(failingLayer))),
          ),
        ).rejects.toThrow("boom");
        expect(changes).toEqual([fx.dir, subDir]);
        expect(process.cwd()).toBe(subDir);
      } finally {
        process.chdir(originalCwd);
      }
    });
  },
);
