/**
 * The Markdown body readers of the `agents` mode of `omp-smoke.ts`, and the expectation of one agent that the mode
 * checks. The module has no side effect at import, so unit tests can load it (`cli/test/unit/verifySmokeMarkdown.test.ts`).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "./smokeTalkTurns.ts";

const LEADING_HTML_COMMENTS = /^(?:(?:\s*<!--[\s\S]*?-->)+)/;

/**
 * The body that the frontmatter reader of omp 19.4.1 gives a Markdown file (packages/utils/src/frontmatter.ts): it
 * reads `\r\n` and a lone `\r` as LF and, in its repair mode, drops HTML comments before an opening `---`. A text that
 * starts with `---` has a frontmatter when a later line starts with `---`: the first `\n---` from index 3 closes it,
 * also a line with trailing spaces or more dashes, and it can end the file. The body is the text after those four
 * characters, trimmed; a text without a frontmatter is all body, untrimmed. With `repair` false, as the skill prompt
 * loader of omp reads a `SKILL.md`, a leading HTML comment stays, so its text has no frontmatter.
 */
function ompMarkdownBody(source: string, repair = true): string {
  const lf = source.replace(/\r\n?/g, "\n");
  const comments = repair ? LEADING_HTML_COMMENTS.exec(lf) : null;
  const rest = comments ? lf.slice(comments[0].length) : "";
  const normalized = comments && /^\s*---/.test(rest) ? rest.replace(/^\s+/, "") : lf;
  if (!normalized.startsWith("---")) return normalized;
  const end = normalized.indexOf("\n---", 3);
  return end === -1 ? normalized : normalized.slice(end + 4).trim();
}

/**
 * The body of a `SKILL.md` as the skill prompt loader of omp 19.4.1 reads it (`loadSkillPromptBody` in
 * packages/coding-agent/src/extensibility/skills.ts): Bun's Blob text decoding drops a leading UTF-8 byte order mark
 * before the fence check, and the frontmatter reader runs with `repair: false`.
 */
export const ompSkillPromptBody = (source: string): string =>
  ompMarkdownBody(source.replace(/^\uFEFF/, ""), false);

/**
 * The body of a Markdown file as `read` gives it (the agent reader ompMarkdownBody by default), trimmed. A file that
 * cannot be read, such as a missing file or a folder, gives the problem instead.
 */
export function markdownBody(
  file: string,
  label: string,
  read: (source: string) => string = ompMarkdownBody,
): { readonly body: string } | { readonly problem: string } {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    const code = isObject(error) ? error["code"] : undefined;
    return {
      problem:
        code === "ENOENT"
          ? `the ${label} file ${file} does not exist`
          : `the ${label} file ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const body = read(source).trim();
  return body === "" ? { problem: `the ${label} file ${file} has no body` } : { body };
}

const REVIEWER_AGENTS = ["code-reviewer", "plan-reviewer"];

export function requiredAgents(root: string): string[] {
  const agentsDir = join(root, "agents");
  const paired = existsSync(agentsDir)
    ? readdirSync(agentsDir)
        .filter((file) => file.endsWith(".md"))
        .map((file) => file.slice(0, -".md".length))
        .filter((agent) => existsSync(join(root, "skills", agent, "SKILL.md")))
    : [];
  return Array.from(new Set([...REVIEWER_AGENTS, ...paired])).sort();
}

/** The expected agent body and skill body of one required agent, or the problem that stops its check. */
export interface AgentExpectation {
  readonly agent: string;
  readonly body: string;
  readonly skill: string;
  readonly problem: string;
}

/**
 * Reads the agent file of `agent` in the plugin `root` in omp's repair mode, and its `SKILL.md` as the skill prompt
 * loader reads it (ompSkillPromptBody). A file that is missing, unreadable, or without a body is a problem of this
 * agent only.
 */
export function agentExpectation(root: string, agent: string): AgentExpectation {
  const body = markdownBody(join(root, "agents", `${agent}.md`), "agent");
  const skill = markdownBody(join(root, "skills", agent, "SKILL.md"), "skill", ompSkillPromptBody);
  return {
    agent,
    body: "body" in body ? body.body : "",
    skill: "body" in skill ? skill.body : "",
    problem: "problem" in body ? body.problem : "problem" in skill ? skill.problem : "",
  };
}
