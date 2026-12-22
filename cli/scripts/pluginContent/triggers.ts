import { basename, dirname, relative, sep } from "node:path";
import { readFrontmatter } from "../../src/skills/frontmatter.ts";
import { textField } from "../../src/skills/rubric.ts";
import { loadPluginContent, type PluginContent } from "./load.ts";

/**
 * The trigger collision check of DocksDocks/docks (`tests/skill-trigger-collision.mjs`),
 * ported to the kit plugin. It finds two skills whose descriptions share
 * enough significant trigger tokens to compete for the same prompt, and fails
 * the pair when neither description names the other skill (the
 * "Not for … (use <sibling>)" form). It is a heuristic, not a semantic test.
 * Raise OVERLAP_FAIL only to admit a new routed pair, never to hide an
 * unrouted collision.
 */

/** The shared significant tokens at or above which an unrouted pair fails. */
const OVERLAP_FAIL = 5;

/** Tokens with no trigger signal: structure words and words that every skill uses. */
const STOP = new Set([
  "use",
  "when",
  "not",
  "for",
  "the",
  "a",
  "an",
  "or",
  "and",
  "of",
  "to",
  "in",
  "on",
  "with",
  "into",
  "from",
  "via",
  "per",
  "its",
  "it",
  "this",
  "that",
  "these",
  "those",
  "is",
  "are",
  "be",
  "as",
  "at",
  "by",
  "if",
  "then",
  "than",
  "also",
  "each",
  "any",
  "you",
  "your",
  "they",
  "them",
  "their",
  "one",
  "two",
  "three",
  "new",
  "existing",
  "skill",
  "skills",
  "agent",
  "agents",
  "project",
  "projects",
  "code",
  "codebase",
  "file",
  "files",
  "user",
  "users",
  "docks",
  "claude",
  "codex",
  "runtime",
  "tool",
  "tools",
  "work",
  "working",
  "run",
  "runs",
  "running",
  "using",
  "used",
  "uses",
  "over",
  "after",
  "before",
  "every",
  "all",
  "between",
  "across",
  "about",
  "against",
  "set",
  "up",
  "out",
  "no",
  "do",
  "does",
  "doing",
  "done",
  "e",
  "g",
  "eg",
  "ie",
  "page",
  "pages",
  "gaps",
  "gap",
  "incl",
  "etc",
  "multiple",
  "single",
  "list",
]);

interface TriggerSkill {
  readonly name: string;
  readonly file: string;
  readonly description: string;
  readonly tokens: ReadonlySet<string>;
}

function tokens(description: string): Set<string> {
  return new Set(
    description
      .toLowerCase()
      .replace(/[^a-z0-9/+.-]+/g, " ")
      .split(/\s+/)
      .map((word) => word.replace(/^[./-]+|[./-]+$/g, ""))
      .filter((word) => word.length >= 3 && !STOP.has(word) && !/^\d+$/.test(word)),
  );
}

/**
 * The positive trigger surface: the text before "Not for". The words of the
 * exclusion clause send a prompt away, so they do not count as overlap. The
 * routing test still reads the full description.
 */
function positiveSurface(description: string): string {
  const match = /\bNot for\b|[.;]\s+Not\s/i.exec(description);
  return match === null ? description : description.slice(0, match.index);
}

/** A pair routes when one description names the other skill. */
const routes = (a: TriggerSkill, b: TriggerSkill): boolean =>
  a.description.toLowerCase().includes(b.name.toLowerCase()) ||
  b.description.toLowerCase().includes(a.name.toLowerCase());

/** Each unrouted pair of skills that shares OVERLAP_FAIL or more trigger tokens. */
export function checkTriggerCollisions(repoRoot: string, content?: PluginContent): Array<string> {
  const loaded = content ?? loadPluginContent(repoRoot);
  const skills: Array<TriggerSkill> = [];
  for (const file of loaded.skillFiles) {
    const front = readFrontmatter(loaded.text(file));
    if (front.ok && front.value["disable-model-invocation"] === true) continue;
    const description = front.ok ? textField(front.value, "description") : "";
    if (description === "") continue;
    skills.push({
      name: basename(dirname(file)),
      file: relative(repoRoot, file).split(sep).join("/"),
      description,
      tokens: tokens(positiveSurface(description)),
    });
  }
  const failures: Array<string> = [];
  for (const [index, a] of skills.entries()) {
    for (const b of skills.slice(index + 1)) {
      const shared = [...a.tokens].filter((token) => b.tokens.has(token));
      if (shared.length >= OVERLAP_FAIL && !routes(a, b)) {
        failures.push(
          `${a.file} and ${b.file} share ${shared.length} trigger tokens [${shared.join(" ")}], but neither description routes to the other (add a "Not for… (use <sibling>)" clause)`,
        );
      }
    }
  }
  return failures;
}
