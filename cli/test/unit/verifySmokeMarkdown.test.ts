import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { markdownBody } from "../../../.agents/skills/verify/scripts/smokeMarkdown.ts";

// Each row: the text of the agent file and the body that omp 19.4.1 gives the agent, or undefined when the file has
// no body.
const cases: ReadonlyArray<readonly [string, string, string | undefined]> = [
  ["a closing fence with trailing spaces", "---\nname: a\n---  \nBody.\n", "Body."],
  ["a closing fence with trailing spaces and no body", "---\nname: a\n---  \n", undefined],
  ["CRLF and lone CR line ends", "---\r\nname: a\r\n---\r\nBody\rmore\r\n", "Body\nmore"],
  ["a closing fence that ends the file", "---\nname: a\n---", undefined],
  ["no frontmatter", "Body.\n", "Body."],
  [
    "a leading HTML comment before the frontmatter",
    "<!-- generated -->\n---\nname: a\n---\nBody.\n",
    "Body.",
  ],
  ["a closing line that starts with four dashes", "---\nname: a\n----\nBody.\n", "-\nBody."],
];

describe("markdownBody", () => {
  it.each(cases)(
    "markdownBody reads an agent file with %s as omp 19.4.1 does",
    (_, source, body) => {
      const folder = mkdtempSync(join(tmpdir(), "smoke-markdown-"));
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      const file = join(folder, "agent.md");
      writeFileSync(file, source);
      expect(markdownBody(file, "agent")).toStrictEqual(
        body === undefined ? { problem: `the agent file ${file} has no body` } : { body },
      );
    },
  );
});
