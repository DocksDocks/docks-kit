import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  agentExpectation,
  agentsWithOwnSkill,
  markdownBody,
  ompSkillPromptBody,
} from "../../../.agents/skills/verify/scripts/smokeMarkdown.ts";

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

// Each row: the text of a SKILL.md and the body that the skill prompt loader of omp 19.4.1 gives it.
const skillCases: ReadonlyArray<readonly [string, string, string]> = [
  [
    "a leading HTML comment, which the strict reader keeps",
    "<!-- generated -->\n---\nname: a\n---\nBody.\n",
    "<!-- generated -->\n---\nname: a\n---\nBody.",
  ],
  ["a UTF-8 byte order mark before the frontmatter", "\uFEFF---\nname: a\n---\nBody.\n", "Body."],
];

describe("markdownBody with the skill prompt reader", () => {
  it.each(skillCases)(
    "markdownBody reads a SKILL.md with %s as the omp 19.4.1 skill prompt loader does",
    (_, source, body) => {
      const folder = mkdtempSync(join(tmpdir(), "smoke-markdown-"));
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      const file = join(folder, "SKILL.md");
      writeFileSync(file, source);
      expect(markdownBody(file, "skill", ompSkillPromptBody)).toStrictEqual({ body });
    },
  );
});

it("agentsWithOwnSkill requires an agent by its skill folder, also when its file has no autoload key", () => {
  const root = mkdtempSync(join(tmpdir(), "smoke-markdown-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "agents"));
  for (const skill of ["keyed", "unkeyed"]) {
    mkdirSync(join(root, "skills", skill), { recursive: true });
    writeFileSync(join(root, "skills", skill, "SKILL.md"), `---\nname: ${skill}\n---\nBody.\n`);
  }
  writeFileSync(
    join(root, "agents", "keyed.md"),
    "---\nname: keyed\nautoloadSkills:\n  - keyed\n---\nBody.\n",
  );
  writeFileSync(join(root, "agents", "unkeyed.md"), "---\nname: unkeyed\n---\nBody.\n");
  writeFileSync(
    join(root, "agents", "solo.md"),
    "---\nname: solo\nautoloadSkills:\n  - keyed\n---\nBody.\n",
  );
  writeFileSync(join(root, "agents", "notes.txt"), "no agent\n");

  expect(agentsWithOwnSkill(root)).toStrictEqual(["keyed", "unkeyed"]);
});

it("agentExpectation reads the SKILL.md of an agent with the skill prompt reader and its agent file in repair mode", () => {
  const root = mkdtempSync(join(tmpdir(), "smoke-markdown-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "agents"));
  mkdirSync(join(root, "skills", "code-reviewer"), { recursive: true });
  writeFileSync(
    join(root, "agents", "code-reviewer.md"),
    "<!-- generated -->\n---\nname: code-reviewer\n---\nAgent body.\n",
  );
  writeFileSync(
    join(root, "skills", "code-reviewer", "SKILL.md"),
    "\uFEFF---\nname: code-reviewer\n---\nSkill body.\n",
  );
  expect(agentExpectation(root, "code-reviewer")).toStrictEqual({
    agent: "code-reviewer",
    body: "Agent body.",
    skill: "Skill body.",
    problem: "",
  });
});
