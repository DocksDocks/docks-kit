/**
 * The Markdown body reader of the `agents` mode of `omp-smoke.ts`. The module has no side effect at import, so unit
 * tests can load it (`cli/test/unit/verifySmokeMarkdown.test.ts`).
 */
import { readFileSync } from "node:fs";
import { isObject } from "./smokeTalkTurns.ts";

const LEADING_HTML_COMMENTS = /^(?:(?:\s*<!--[\s\S]*?-->)+)/;

/**
 * The body that the frontmatter reader of omp 19.4.1 gives a Markdown file (packages/utils/src/frontmatter.ts): it
 * reads `\r\n` and a lone `\r` as LF and drops HTML comments before an opening `---`. A text that starts with `---`
 * has a frontmatter when a later line starts with `---`: the first `\n---` from index 3 closes it, also a line with
 * trailing spaces or more dashes, and it can end the file. The body is the text after those four characters, trimmed;
 * a text without a frontmatter is all body, untrimmed.
 */
export function ompMarkdownBody(source: string): string {
  const lf = source.replace(/\r\n?/g, "\n");
  const comments = LEADING_HTML_COMMENTS.exec(lf);
  const rest = comments ? lf.slice(comments[0].length) : "";
  const normalized = comments && /^\s*---/.test(rest) ? rest.replace(/^\s+/, "") : lf;
  if (!normalized.startsWith("---")) return normalized;
  const end = normalized.indexOf("\n---", 3);
  return end === -1 ? normalized : normalized.slice(end + 4).trim();
}

/**
 * The body of a Markdown file as omp reads it (ompMarkdownBody), trimmed. A file that cannot be read, such as a
 * missing file or a folder, gives the problem instead.
 */
export function markdownBody(
  file: string,
  label: string,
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
  const body = ompMarkdownBody(source).trim();
  return body === "" ? { problem: `the ${label} file ${file} has no body` } : { body };
}
