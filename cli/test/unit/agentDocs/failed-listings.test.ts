import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";

import {
  AGENT_DOCS_HOST_SUPPORTED,
  BASE,
  BASE_FILES,
  C3_NEXT_TO,
  C3_NO_FILE,
  IS_ROOT,
  ROOT_AGENTS,
  SCAN_FAILED,
  STALE,
  expectRun,
  fixture,
  listingFailed,
  routed,
  run,
} from "../../lib/agentDocs/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const REVIEW = "ask the user to review the migration proposal of agent-first-setup";
const C3_UNREADABLE = (name: string, file: string): string =>
  `FAIL C3 ${name} that omp cannot read (omp skips a file that it cannot read; ${REVIEW}): ${file}`;
const C3_NOT_LOADED = (file: string): string =>
  `FAIL C3 CLAUDE.md next to an AGENTS.md that omp cannot load (the AGENTS.md cannot be read or is empty; ${REVIEW}): ${file}`;
const cannotRead = (file: string): string =>
  `agent-docs: cannot read ${file} (EACCES); make it readable and run the check again\n`;
const nodeReadErrors = (file: string): Array<string> =>
  ["C5", "C7", "C8"].map((check) => `ERROR ${check} cannot read ${file}`);

// (f) the old blocks read a failed `git ls-files`, an unreadable folder, or an unreadable file as no match.
describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "failed listings and unreadable files",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("a corrupt git index prints ERROR lines in agent-first check and detect; the legacy context walk does not read it", () => {
      const fx = fixture({ ...BASE, files: { ...BASE_FILES, "CLAUDE.md": "rules\n" } });
      writeFileSync(join(fx.dir, ".git/index"), "not an index\n");
      // Each failed `git ls-files` prints git's message and the status it stopped with.
      const corrupt =
        "fatal: .git/index: index file smaller than expected\nagent-docs: git ls-files stopped with the status 128; fix the cause and run the check again\n";
      expectRun(
        run("agent-first", ["check"], fx),
        2,
        [
          listingFailed("C2"),
          C3_NEXT_TO("CLAUDE.md"),
          ...["C5", "C6", "C7", "C8"].map(listingFailed),
        ],
        corrupt.repeat(5),
      );
      expectRun(
        run("agent-first", ["detect"], fx),
        2,
        [
          fx.dir,
          "root AGENTS.md: present",
          ".agents/skills: present",
          "legacy: CLAUDE.md",
          listingFailed("node:"),
          "pull-request template: .github/pull_request_template.md (file)",
          "verify skill: present",
        ],
        corrupt,
      );
    });

    it.skipIf(IS_ROOT)(
      "a folder that cannot be listed, ignored by git or outside git, stops detect and check before any other reader",
      () => {
        const cannotList =
          "agent-docs: cannot list the folder locked (EACCES); make it readable and run the check again\n";
        // git skips an ignored folder, but omp loads an ignored CLAUDE.md, so the scan must list it.
        const ignored = fixture({
          ...BASE,
          files: { ...BASE_FILES, ".gitignore": "locked/\n" },
          dirs: ["locked"],
          modes: { locked: 0o000 },
        });
        const outside = fixture({
          git: false,
          files: { "AGENTS.md": ROOT_AGENTS },
          dirs: ["locked"],
          modes: { locked: 0o000 },
        });
        for (const fx of [ignored, outside]) {
          expectRun(run("agent-first", ["detect"], fx), 2, [fx.dir, SCAN_FAILED], cannotList);
          expectRun(run("agent-first", ["check"], fx), 2, [SCAN_FAILED], cannotList);
        }
      },
    );

    it.skipIf(IS_ROOT)(
      "in a folder that can be listed but not searched, a CLAUDE.md still counts, and a .claude link that cannot be read stops detect and check",
      () => {
        // Mode r--: the folder listing gives each entry and its kind, but no lookup of an entry in it succeeds.
        // git ignores the folder, so only the legacy scan lists it.
        const listed = { ...BASE_FILES, ".gitignore": "locked/\n" };
        const source = fixture({
          git: true,
          files: { ...listed, "locked/CLAUDE.md": "rules\n" },
          modes: { locked: 0o444 },
        });
        expectRun(run("agent-first", ["detect"], source), 0, [
          source.dir,
          "root AGENTS.md: present",
          ".agents/skills: present",
          "legacy: locked/CLAUDE.md",
          "pull-request template: .github/pull_request_template.md (file)",
          "verify skill: present",
        ]);
        // Detect still lists the source; C3 reports that omp's exact lookup cannot open it, not that it is missing.
        expectRun(run("agent-first", ["check"], source), 0, [
          C3_NO_FILE("CLAUDE.md", "locked/CLAUDE.md"),
        ]);
        const link = fixture({
          git: true,
          files: listed,
          links: { "locked/.claude": "../elsewhere" },
          modes: { locked: 0o444 },
        });
        const linkReadError =
          "agent-docs: cannot read the legacy link locked/.claude (EACCES); check search permission on its parent folders and run the check again\n";
        expectRun(run("agent-first", ["detect"], link), 2, [link.dir, SCAN_FAILED], linkReadError);
        expectRun(run("agent-first", ["check"], link), 2, [SCAN_FAILED], linkReadError);
      },
    );

    it.skipIf(IS_ROOT)("an unreadable file prints ERROR C<n>, except for C3", () => {
      const claude = fixture({
        ...BASE,
        files: { ...BASE_FILES, "CLAUDE.md": "@AGENTS.md\n" },
        modes: { "CLAUDE.md": 0o000 },
      });
      expectRun(run("agent-first", ["check"], claude), 0, [
        C3_UNREADABLE("CLAUDE.md", "CLAUDE.md"),
      ]);
      const node = fixture({
        ...BASE,
        files: { ...BASE_FILES, "AGENTS.md": routed("api/AGENTS.md"), "api/AGENTS.md": STALE },
        modes: { "api/AGENTS.md": 0o000 },
      });
      expectRun(
        run("agent-first", ["check"], node),
        2,
        nodeReadErrors("api/AGENTS.md"),
        cannotRead("api/AGENTS.md").repeat(3),
      );
    });

    it.skipIf(IS_ROOT)("an AGENTS.md takes no precedence over an unreadable CLAUDE.md", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "CLAUDE.md": "rules\n" },
        modes: { "CLAUDE.md": 0o000 },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [C3_UNREADABLE("CLAUDE.md", "CLAUDE.md")]);
    });

    it.skipIf(IS_ROOT)("an unreadable .claude/CLAUDE.md takes no precedence over AGENTS.md", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, ".claude/CLAUDE.md": "rules\n" },
        modes: { ".claude/CLAUDE.md": 0o000 },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [
        C3_UNREADABLE(".claude/CLAUDE.md", ".claude/CLAUDE.md"),
      ]);
    });

    it.skipIf(IS_ROOT)(
      "an unreadable AGENTS.md takes no precedence over the CLAUDE.md next to it",
      () => {
        const fx = fixture({
          ...BASE,
          files: {
            ...BASE_FILES,
            "AGENTS.md": routed("api/AGENTS.md"),
            "api/AGENTS.md": STALE,
            "api/CLAUDE.md": "rules\n",
          },
          modes: { "api/AGENTS.md": 0o000 },
        });
        expectRun(
          run("agent-first", ["check"], fx),
          2,
          [C3_NOT_LOADED("api/CLAUDE.md"), ...nodeReadErrors("api/AGENTS.md")],
          cannotRead("api/AGENTS.md").repeat(3),
        );
      },
    );

    it("an empty AGENTS.md takes no precedence over the CLAUDE.md next to it", () => {
      const fx = fixture({
        ...BASE,
        files: {
          ...BASE_FILES,
          "AGENTS.md": routed("api/AGENTS.md"),
          "api/AGENTS.md": "",
          "api/CLAUDE.md": "rules\n",
        },
      });
      expectRun(run("agent-first", ["check"], fx), 0, [C3_NOT_LOADED("api/CLAUDE.md")]);
    });

    it.skipIf(IS_ROOT)("a listing error encodes its path as the records do", () => {
      const fx = fixture({
        git: false,
        files: { "AGENTS.md": ROOT_AGENTS },
        dirs: ["lock\ned"],
        modes: { "lock\ned": 0o000 },
      });
      const cannotList =
        'agent-docs: cannot list the folder "lock\\ned" (EACCES); make it readable and run the check again\n';
      expectRun(run("agent-first", ["check"], fx), 2, [SCAN_FAILED], cannotList);
    });

    it.skipIf(IS_ROOT)("a read error encodes its path as the records do", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "AGENTS.md": routed('q"a/AGENTS.md'), 'q"a/AGENTS.md': STALE },
        modes: { 'q"a/AGENTS.md': 0o000 },
      });
      const shown = '"q\\"a/AGENTS.md"';
      expectRun(
        run("agent-first", ["check"], fx),
        2,
        nodeReadErrors(shown),
        cannotRead(shown).repeat(3),
      );
    });

    it("a non-ASCII node is routed and read", () => {
      const fx = fixture({
        ...BASE,
        files: { ...BASE_FILES, "AGENTS.md": routed("é/AGENTS.md"), "é/AGENTS.md": STALE },
      });
      // (f) git quoted the path, so the old block printed a false `FAIL C2` and `FINDING C5` line for it.
      expectRun(run("agent-first", ["check"], fx), 0, []);
    });
  },
);
