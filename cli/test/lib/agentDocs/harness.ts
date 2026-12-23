/**
 * The agent-docs suites' harness, ported from DocksDocks/docks
 * `scripts/tests/unit/agent-docs-scripts.test.mjs`.
 *
 * Each case builds its fixture folders under the system temporary directory,
 * runs a helper there through `runCli`, and compares the whole stdout, the
 * whole stderr, and the exit status. The folders go away when the case ends.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Effect } from "effect";

import { runAgentDocs } from "../../../src/agentDocs/commands";
import { AgentDocsServicesLive } from "../../../src/agentDocs/services";
import { BUN_RUNTIME, type CliResult, runCli } from "../cliEntry";
import {
  type Fixture,
  type FixtureOptions,
  IS_ROOT,
  captureInProcess,
  expectRun,
  fixture,
} from "../cliHarness";
import { TEST_TIMEOUT_MS } from "../spawnTimeout";
import { type Helper, usageLine } from "./entry";

export { type Fixture, IS_ROOT, captureInProcess, expectRun, fixture };

const MARKDOWN_BRIDGE_TIMEOUT_MS = TEST_TIMEOUT_MS;
const MARKDOWN_BRIDGE_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

const MARKDOWN_AST_SCRIPT = `
const tags = [
  "heading","paragraph","blockquote","code","list","listItem","hr",
  "table","thead","tbody","tr","th","td",
  "strong","emphasis","link","image","codespan","strikethrough","html","text",
];
const text = await Bun.stdin.text();
const rawOptions = process.argv[1];
const options = rawOptions ? JSON.parse(rawOptions) : undefined;
let nonce = 0;
let open = "\\u0002M0:";
let close = ":0\\u0003";
while (text.includes(open) || text.includes(close)) {
  nonce += 1;
  open = "\\u0002M" + String(nonce) + ":";
  close = ":" + String(nonce) + "\\u0003";
}
const nodes = [];
const callbacks = {};
for (const tag of tags) {
  callbacks[tag] = (children = "", meta) => {
    const id = nodes.length;
    nodes.push(meta === undefined ? { tag, children } : { tag, children, meta });
    return open + String(id) + close;
  };
}
const root = Bun.markdown.render(text, callbacks, options);
process.stdout.write(JSON.stringify({ open, close, root, nodes }));
`;

interface MarkdownAstNode {
  readonly tag: string;
  readonly children: string;
  readonly meta?: unknown;
}

interface MarkdownAst {
  readonly open: string;
  readonly close: string;
  readonly root: string;
  readonly nodes: ReadonlyArray<MarkdownAstNode>;
}

const markdownAstCache = new Map<string, MarkdownAst>();

function parseMarkdownAst(text: string, options?: Record<string, unknown>): MarkdownAst {
  const key = options === undefined ? text : `${JSON.stringify(options)}\0${text}`;
  const cached = markdownAstCache.get(key);
  if (cached !== undefined) return cached;
  const args =
    options === undefined
      ? ["-e", MARKDOWN_AST_SCRIPT]
      : ["-e", MARKDOWN_AST_SCRIPT, JSON.stringify(options)];
  const result = spawnSync(BUN_RUNTIME, args, {
    input: text,
    encoding: "utf8",
    timeout: MARKDOWN_BRIDGE_TIMEOUT_MS,
    maxBuffer: MARKDOWN_BRIDGE_MAX_BUFFER_BYTES,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    const termination =
      result.status === null ? `signal ${String(result.signal)}` : `exit ${String(result.status)}`;
    throw new Error(`markdownAst bridge failed (${termination}): ${result.stderr}`);
  }
  const ast: MarkdownAst = JSON.parse(result.stdout);
  markdownAstCache.set(key, ast);
  return ast;
}

function renderMarkdownAst(
  ast: MarkdownAst,
  callbacks: Readonly<Record<string, ((children: string, meta?: unknown) => unknown) | undefined>>,
): string {
  const evaluate = (segment: string): string => {
    let out = "";
    let cursor = 0;
    while (cursor < segment.length) {
      const start = segment.indexOf(ast.open, cursor);
      if (start === -1) {
        out += segment.slice(cursor);
        break;
      }
      out += segment.slice(cursor, start);
      const idStart = start + ast.open.length;
      const end = segment.indexOf(ast.close, idStart);
      if (end === -1) {
        out += segment.slice(start);
        break;
      }
      const id = Number(segment.slice(idStart, end));
      const node = ast.nodes[id];
      if (node !== undefined) {
        const renderedChildren = evaluate(node.children);
        const callback = callbacks[node.tag];
        if (typeof callback === "function") {
          const produced = callback(renderedChildren, node.meta);
          if (typeof produced === "string") out += produced;
        } else if (node.tag !== "hr") {
          out += renderedChildren;
        }
      }
      cursor = end + ast.close.length;
    }
    return out;
  };
  return evaluate(ast.root);
}

export function withBunMarkdown<T>(fn: () => T): T {
  if (Reflect.get(globalThis, "Bun") !== undefined) return fn();
  Reflect.set(globalThis, "Bun", {
    markdown: {
      render: (
        text: string,
        callbacks: Readonly<
          Record<string, ((children: string, meta?: unknown) => unknown) | undefined>
        > = {},
        options?: Record<string, unknown>,
      ): string => renderMarkdownAst(parseMarkdownAst(text, options), callbacks),
    },
  });
  try {
    return fn();
  } finally {
    Reflect.deleteProperty(globalThis, "Bun");
  }
}

/**
 * The fixtures need symlinks, a FIFO, and POSIX modes, and the helpers report
 * POSIX paths, so the suites run on Linux and macOS only.
 */
export const AGENT_DOCS_HOST_SUPPORTED = process.platform !== "win32";

/**
 * Whether the file system of the fixture folders keeps names that differ only in letter case apart. The default
 * macOS file system does not, so a fixture that holds such a pair cannot exist there.
 */
export const CASE_SENSITIVE_NAMES = ((): boolean => {
  const probe = mkdtempSync(join(tmpdir(), "agent-docs-case-"));
  try {
    writeFileSync(join(probe, "a"), "");
    return !existsSync(join(probe, "A"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();
export const CASE_INSENSITIVE_SKIP =
  "the file system does not keep names that differ only in letter case apart";

/** Run `<helper> <args>` in the fixture folder, or in its subfolder `sub`. */
export function run(helper: Helper, args: ReadonlyArray<string>, fx: Fixture, sub = ""): CliResult {
  return captureInProcess(join(fx.dir, sub), fx.env, () =>
    withBunMarkdown(() =>
      Effect.runSync(runAgentDocs([helper, ...args]).pipe(Effect.provide(AgentDocsServicesLive))),
    ),
  );
}

export function runCliHelper(
  helper: Helper,
  args: ReadonlyArray<string>,
  fx: Fixture,
  sub = "",
): CliResult {
  return runCli(["agent-docs", helper, ...args], { cwd: join(fx.dir, sub), env: fx.env });
}

/** A usage error: exit 1, no stdout, and the usage line of the entry on stderr. */
export function expectUsage(result: CliResult, helper: Helper): void {
  expectRun(result, 1, [], `${usageLine(helper)}\n`);
}

/** Every entry below a fixture folder except .git: a file gives its text, a symlink its target, a folder `folder`. */
export function treeEntries(dir: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (folder: string): void => {
    for (const entry of readdirSync(join(dir, folder), { withFileTypes: true })) {
      const relative = posix.join(folder, entry.name);
      if (relative === ".git") continue;
      const abs = join(dir, relative);
      if (entry.isSymbolicLink()) entries[relative] = `link ${readlinkSync(abs)}`;
      else if (entry.isDirectory()) {
        entries[relative] = "folder";
        walk(relative);
      } else entries[relative] = readFileSync(abs, "utf8");
    }
  };
  walk("");
  return entries;
}

// The fixture texts and the expected lines that several suites share.

export const STALE = "Pointers here name concepts; check each one before you trust it.\n";
export const ROOT_AGENTS = `# Repo\n\nBuild with \`make build\`, test with \`make test\`, and lint with \`make lint\`.\n\n${STALE}`;
export const routed = (...nodes: ReadonlyArray<string>): string =>
  `${ROOT_AGENTS}\n## Context tree\n\n| Node | Scope |\n|---|---|\n${nodes.map((n) => `| \`${n}\` | folder |\n`).join("")}`;
export const skill = (name: string, description: string): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
export const VERIFY_SKILL = `${skill("verify", '"Use when checking this repository end to end."')}
| Id | Flow | Command | Expected result |
|---|---|---|---|
| V1 | Build | \`make build\` | exit 0 |
`;
export const MARKED_SKILL = `${skill("verify", '"Use when checking this repository end to end."')}
| Id | Flow | Command | Expected result |
|---|---|---|---|
| V1 | Build | \`make build\` | not observed: expect exit 0 |
| V2 | Test | \`make test\` | not observed: expect exit 0; got make: *** [test] Error 1 |
`;
export const MARKS = [
  "10:| V1 | Build | `make build` | not observed: expect exit 0 |",
  "11:| V2 | Test | `make test` | not observed: expect exit 0; got make: *** [test] Error 1 |",
];
export const TEST_SKILL = skill("x", '"Use when testing."');

/** A repository that passes every agent-first check; each check case adds or removes entries. */
export const BASE_FILES: Readonly<Record<string, string | undefined>> = {
  "AGENTS.md": ROOT_AGENTS,
  ".agents/skills/verify/SKILL.md": VERIFY_SKILL,
  ".github/pull_request_template.md": "## Checklist\n",
};
export const BASE: FixtureOptions = { git: true, files: BASE_FILES };

/** One non-git folder: the node walk prunes vendor/ and node_modules/, the legacy context walk only node_modules/. */
export const NON_GIT: FixtureOptions = {
  git: false,
  files: {
    "AGENTS.md": ROOT_AGENTS,
    "CLAUDE.md": "rules\n",
    "CLAUDE.local.md": "mine\n",
    "dist/CLAUDE.md": "built\n",
    "sub/AGENTS.md": STALE,
    "vendor/CLAUDE.md": "vendored\n",
    "vendor/CLAUDE.local.md": "vendored\n",
    "node_modules/pkg/AGENTS.md": STALE,
  },
};

export const PR_ERROR = "ERROR pull-request template check failed (see the message above)";
export const C1 = (kind: string): string =>
  `FINDING C1 root AGENTS.md names no ${kind} command (add it, or accept: the repo has none or one gate covers it)`;
export const C9_NO_SKILL =
  "FINDING C9 no .agents/skills/verify/SKILL.md (add it in Step 2b, or accept: the repo has no runnable surface)";
export const C10_NONE =
  "FINDING C10 no usable pull-request template (add it in Step 2c, or accept: the repository wants none)";
export const C10_ERROR = "ERROR C10 pull-request template check failed (see the message above)";
const REVIEW = "ask the user to review the migration proposal of agent-first-setup";
export const C3_NEXT_TO = (file: string): string =>
  `FAIL C3 CLAUDE.md next to an AGENTS.md (AGENTS.md takes precedence; ${REVIEW}): ${file}`;
export const C3_CLAUDE_FOLDER = (file: string): string =>
  `FAIL C3 .claude/CLAUDE.md (can replace AGENTS.md when a session starts in that folder; ${REVIEW}): ${file}`;
/** A CLAUDE.md or .claude/CLAUDE.md (`name`) in a letter case that omp's exact lookup does not reach. */
export const C3_CASE = (name: string, file: string): string =>
  `FINDING C3 ${name} in another letter case (omp opens only the exact name ${name}, so it does not load this file; ${REVIEW}): ${file}`;
/** A CLAUDE.md or .claude/CLAUDE.md (`name`) that omp's exact lookup reaches but cannot read as a file. */
export const C3_NO_FILE = (name: string, file: string): string =>
  `FINDING C3 ${name} that omp's exact lookup cannot open as a file (a dangling link, a link loop, a folder, or an entry in a folder that cannot be searched; omp does not load it; ${REVIEW}): ${file}`;
export const C3_ALONE = (file: string): string =>
  `FINDING C3 CLAUDE.md without an AGENTS.md next to it (use AGENTS.md; ${REVIEW}): ${file}`;
export const C3_PERSONAL = (file: string): string =>
  `FINDING C3 CLAUDE.local.md that omp does not load (personal file; the user decides: list it in contextFiles.extra, move it to ~/.omp/agent/AGENTS.md, or keep it): ${file}`;
export const C4 = (entry: string): string =>
  `FINDING C4 legacy .claude entry (agent-first-setup proposes its cleanup; only the user applies it): ${entry}`;
export const C4_LINK = (entry: string, target: string): string =>
  `FINDING C4 legacy .claude link (target ${target}; never follow, move, or remove it; the user decides): ${entry}`;
export const C4_OTHER = (entry: string): string =>
  `FINDING C4 legacy .claude entry (report only; the user decides): ${entry}`;
export const C3_LINK = (file: string): string =>
  `FAIL C3 CLAUDE.md link to AGENTS.md (it holds no text of its own; ${REVIEW}): ${file}`;
export const C3_CLAUDE_LINK = (link: string, target: string): string =>
  `FINDING C3 legacy .claude link (target ${target}; never followed, so a .claude/CLAUDE.md through it is unverified; ${REVIEW}): ${link}`;

/** The ERROR line of a check whose file listing failed. */
export const listingFailed = (label: string): string =>
  `ERROR ${label} file listing failed (see the message above)`;

/** The only line of a command whose legacy scan failed: no other check runs. */
export const SCAN_FAILED =
  "ERROR legacy scan: file listing failed (see the message above); no other check ran";
/** The last line of a check that found a legacy link: the other checks did not run. */
export const LINKS_BLOCK =
  "ERROR the other checks did not run: each legacy link above blocks them until the user resolves it";
