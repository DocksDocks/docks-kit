import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_REFERENCES,
  contractFiles,
  contractSectionsOf,
  contractText,
  skillReferencePath,
} from "../../lib/contractFiles";

const SKILLS = dirname(dirname(CONTRACT_REFERENCES));
const RUNS = join(SKILLS, "ultra-yolo", "references", "runs.md");
const READERS = [
  join(SKILLS, "plan-manager", "SKILL.md"),
  ...["practices.md", "change.md", "run-summary.md", "github-issue-publication.md"].map((file) =>
    join(CONTRACT_REFERENCES, file),
  ),
  join(SKILLS, "yolo", "SKILL.md"),
  join(SKILLS, "ultra-yolo", "SKILL.md"),
  RUNS,
];
const sectionPointers = (text: string, section: string): Array<string> =>
  [
    ...text.matchAll(
      new RegExp(
        `\\b${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (?:\\(|in )\`([^\`]+)\``,
        "g",
      ),
    ),
  ].map(([, target]) => target ?? "");

function pointerTarget(target: string): string | undefined {
  if (target.startsWith("skill://")) return skillReferencePath(target);
  return /^[\w.-]+\.md$/.test(target) ? join(CONTRACT_REFERENCES, target) : undefined;
}
const ITEM_SUFFIX = /,? items? \d+(?: (?:and|to) \d+)?$/;

const flat = (text: string): string => text.replace(/\s+/g, " ");
const headingsOf = (text: string): Array<string> =>
  [...text.matchAll(/^#{2,4} (.+)$/gm)].map(([, heading]) => heading ?? "");
const partText = (file: string): string => readFileSync(join(CONTRACT_REFERENCES, file), "utf8");
const ULTRA_YOLO_SECTION = /^## Ultra-yolo runs\n[\s\S]*?(?=^## |(?![\s\S]))/m;
const CHECK_LABEL = /^([A-Z][a-z-]*(?: [a-z-]+)*):(?: |$)/gm;

const contractNames = (): Set<string> =>
  new Set(
    contractFiles().flatMap((file) => {
      const text = partText(file);
      return [
        ...headingsOf(text),
        ...[...text.matchAll(CHECK_LABEL)].map(([, label]) => label ?? ""),
      ];
    }),
  );

describe("plan contract pointers", () => {
  it("names in the Contents table only headings of the file that each row gives", () => {
    const missing = contractSectionsOf(contractText()).filter(
      ({ section, file }) => !headingsOf(partText(file)).includes(section),
    );
    expect(
      missing,
      "add the heading to its file, or correct the Contents row of plan-contract.md",
    ).toEqual([]);
  });

  it("resolves each (<section>) of a contract part to a heading or a named check of the contract", () => {
    const names = contractNames();
    const unresolved = contractFiles().flatMap((file) =>
      [...flat(partText(file)).matchAll(/\(([A-Z][^()`]*)\)/g)]
        .map(([, name]) => (name ?? "").replace(ITEM_SUFFIX, ""))
        .filter((name) => !names.has(name))
        .map((name) => `${file}: (${name})`),
    );
    expect(
      unresolved,
      "name a section of the Contents table, or write the file of a section outside the contract",
    ).toEqual([]);
  });

  it("resolves each contract's <section> of a plan text to a heading or a named check of the contract", () => {
    const names = [...contractNames()];
    const unresolved = READERS.flatMap((file) =>
      [...flat(readFileSync(file, "utf8")).matchAll(/contract's ([A-Z][^.;:()`]*)/g)]
        .map(([, rest]) => rest ?? "")
        .filter(
          (rest) =>
            !names.some((name) => rest.startsWith(name) && !/^[\w-]/.test(rest.slice(name.length))),
        )
        .map((rest) => `${relative(SKILLS, file)}: contract's ${rest}`),
    );
    expect(unresolved, "name a section of the Contents table of plan-contract.md").toEqual([]);
  });

  it("points each ultra-yolo section name of a contract part at runs.md, and each such pointer at a heading", () => {
    const contractHeadings = new Set(contractFiles().flatMap((file) => headingsOf(partText(file))));
    const runsHeadings = headingsOf(readFileSync(RUNS, "utf8"));
    const runsOnly = runsHeadings.filter((name) => !contractHeadings.has(name));
    const findings = contractFiles().flatMap((file) => {
      const text = flat(partText(file).replace(ULTRA_YOLO_SECTION, ""));
      const bare = runsOnly
        .filter((name) =>
          new RegExp(`\\b${name}\\b(?! \\(\`[^\`]*runs\\.md\`\\)| in \`[^\`]*runs\\.md\`)`).test(
            text,
          ),
        )
        .map((name) => `${file}: ${name} without \`skill://ultra-yolo/references/runs.md\``);
      const pointers = runsHeadings.flatMap((name) =>
        sectionPointers(text, name).map((target) => [name, target] as const),
      );
      const dangling = pointers.flatMap(([name, target]) => {
        const resolved = pointerTarget(target);
        if (resolved === undefined) {
          return [
            `${file}: ${name} (${target}) is neither a file of this folder nor a skill:// reference`,
          ];
        }
        if (!existsSync(resolved)) return [`${file}: ${target} does not exist`];
        return headingsOf(readFileSync(resolved, "utf8")).includes(name)
          ? []
          : [`${file}: ${name} is no heading of ${target}`];
      });
      return [...bare, ...dangling];
    });
    expect(
      findings,
      "name the runs.md file after each ultra-yolo section, as practices.md does",
    ).toEqual([]);
  });
});
