import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  agentExpectation,
  markdownBody,
  ompSkillPromptBody,
  requiredAgents,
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

describe("requiredAgents", () => {
  const pluginWithout = (absent: ReadonlyArray<string>): string => {
    const root = mkdtempSync(join(tmpdir(), "smoke-markdown-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "agents"));
    const files: ReadonlyArray<readonly [string, string]> = [
      ["agents/code-reviewer.md", "---\nname: code-reviewer\n---\nBody.\n"],
      ["skills/code-reviewer/SKILL.md", "---\nname: code-reviewer\n---\nBody.\n"],
      ["agents/plan-reviewer.md", "---\nname: plan-reviewer\n---\nBody.\n"],
      ["skills/plan-reviewer/SKILL.md", "---\nname: plan-reviewer\n---\nBody.\n"],
      ["agents/helper.md", "---\nname: helper\nautoloadSkills:\n  - helper\n---\nBody.\n"],
      ["skills/helper/SKILL.md", "---\nname: helper\n---\nBody.\n"],
      ["agents/solo.md", "---\nname: solo\nautoloadSkills:\n  - helper\n---\nBody.\n"],
      ["agents/notes.txt", "no agent\n"],
    ];
    for (const [path, text] of files) {
      if (absent.includes(path)) continue;
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  };

  it("holds the reviewers with no autoload key, and each other agent that has a skill of its name", () => {
    expect(requiredAgents(pluginWithout([]))).toStrictEqual([
      "code-reviewer",
      "helper",
      "plan-reviewer",
    ]);
  });

  it.each([
    ["agents/plan-reviewer.md", "agent"],
    ["skills/plan-reviewer/SKILL.md", "skill"],
    ["agents/code-reviewer.md", "agent"],
    ["skills/code-reviewer/SKILL.md", "skill"],
  ])("keeps a reviewer whose %s is missing, so that its check reports the file", (path, label) => {
    const root = pluginWithout([path]);
    const reviewer = path.includes("plan-reviewer") ? "plan-reviewer" : "code-reviewer";

    expect(requiredAgents(root)).toStrictEqual(["code-reviewer", "helper", "plan-reviewer"]);
    expect(agentExpectation(root, reviewer).problem).toBe(
      `the ${label} file ${join(root, path)} does not exist`,
    );
  });

  it("holds the reviewers of a plugin with no agents folder", () => {
    const root = mkdtempSync(join(tmpdir(), "smoke-markdown-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));

    expect(requiredAgents(root)).toStrictEqual(["code-reviewer", "plan-reviewer"]);
  });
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
