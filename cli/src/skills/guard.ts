import { basename, join } from "node:path";

import { Effect } from "effect";
import * as Iterable from "effect/Iterable";
import { type Document, isAlias, isMap, isScalar } from "yaml";

import type { FileError } from "../fileOperation";
import { SkillFiles } from "./files";
import { fieldNode, type FrontmatterMapping } from "./frontmatter";
import {
  ageDays,
  dateSeconds,
  FRESH_DAYS,
  LISTING_DESCRIPTION_LENGTH,
  MAX_TARGET_BODY_LINES,
  metadataUpdated,
  metadataUpstream,
  MIN_TARGET_BODY_LINES,
  type ParsedSkill,
  parseSkill,
  scoreSkill,
  textField,
} from "./rubric";

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_BODY_LINES = 500;

type Rule =
  | "frontmatter"
  | "duplicate-key"
  | "name"
  | "description"
  | "description-length"
  | "use-when"
  | "updated"
  | "body-length"
  | "references"
  | "slop";

export interface Finding {
  readonly level: "fail" | "warn";
  readonly rule: Rule;
  readonly message: string;
}

const fail = (rule: Rule, message: string): Finding => ({ level: "fail", rule, message });
const warn = (rule: Rule, message: string): Finding => ({ level: "warn", rule, message });

function nameFindings(folder: string, front: FrontmatterMapping): Array<Finding> {
  const field = front["name"];
  const rendered = String(field);
  const name = field === undefined || field === null || field === "" ? folder : rendered;
  const findings: Array<Finding> = [];
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    findings.push(fail("name", `name '${name}' must be lowercase hyphen-case`));
  }
  const length = Iterable.size(name);
  if (length > MAX_NAME_LENGTH) findings.push(fail("name", `name exceeds 64 chars (${length})`));
  if (name !== folder) {
    findings.push(fail("name", `name '${name}' must match directory '${folder}'`));
  }
  return findings;
}

const hasMergeKey = (document: Document.Parsed): boolean =>
  isMap(document.contents) &&
  document.contents.items.some((item) => isScalar(item.key) && item.key.value === "<<");

function descriptionFindings(
  front: FrontmatterMapping,
  document: Document.Parsed,
  vendored: boolean,
): Array<Finding> {
  const node = fieldNode(document, "description");
  if (
    hasMergeKey(document) ||
    isAlias(node) ||
    (isScalar(node) && (node.anchor !== undefined || node.tag !== undefined))
  ) {
    return [
      fail(
        "description",
        "description must be a plain, quoted, or block scalar string (no YAML alias, anchor, or tag)",
      ),
    ];
  }
  const field = front["description"];
  if (field !== undefined && field !== null && typeof field !== "string") {
    const kind = Array.isArray(field)
      ? "list"
      : typeof field === "object"
        ? "mapping"
        : typeof field;
    return [
      fail(
        "description",
        `description must be a YAML string; omp reads a ${kind} as no description — quote it`,
      ),
    ];
  }
  const description = textField(front, "description");
  if (description.trim() === "") return [fail("description", "description must be non-empty")];
  const findings: Array<Finding> = [];
  const length = Iterable.size(description);
  if (length > MAX_DESCRIPTION_LENGTH) {
    findings.push(fail("description-length", `description exceeds 1024 chars (${length})`));
  }
  if (isScalar(node) && node.type === "PLAIN" && node.comment !== undefined) {
    findings.push(
      fail(
        "description",
        "unquoted description contains '#' — quote it (YAML reads ' #' as the start of a comment)",
      ),
    );
  }
  if (length > LISTING_DESCRIPTION_LENGTH) {
    findings.push(
      warn(
        "description-length",
        `description is ${length} chars (>500 crowds the aggregate listing budget)`,
      ),
    );
  }
  if (vendored) {
    if (!/use when/i.test(description)) {
      findings.push(warn("use-when", "description should contain 'Use when'"));
    }
  } else if (!/^use when/i.test(description)) {
    findings.push(warn("use-when", "description should start with 'Use when'"));
  }
  return findings;
}

function updatedFindings(
  front: FrontmatterMapping,
  vendored: boolean,
  nowMillis: number,
): Array<Finding> {
  const updated = metadataUpdated(front);
  if (updated === "") {
    return vendored ? [] : [warn("updated", "metadata.updated missing (YYYY-MM-DD)")];
  }
  const seconds = dateSeconds(updated);
  if (seconds === 0) return [];
  const age = ageDays(Math.floor(nowMillis / 1000), seconds);
  return age > FRESH_DAYS
    ? [warn("updated", `metadata.updated is ${age}d old (>180d reads stale)`)]
    : [];
}

function bodyFindings(lines: number): Array<Finding> {
  const findings: Array<Finding> = [];
  if (lines > MAX_BODY_LINES) {
    findings.push(
      fail(
        "body-length",
        `body is ${lines} lines (hard cap 500) — extract detail into references/`,
      ),
    );
  }
  if (lines < MIN_TARGET_BODY_LINES || lines > MAX_TARGET_BODY_LINES) {
    findings.push(
      warn(
        "body-length",
        `body is ${lines} lines, outside the 80-310 target (agentskills.io: keep the body under 5000 tokens and 500 lines)`,
      ),
    );
  }
  return findings;
}

export function frontFindingsOf(
  dir: string,
  skill: ParsedSkill,
  nowMillis: number,
): Array<Finding> {
  if (!skill.extracted.ok) return [fail("frontmatter", skill.extracted.error), ...bodyFindings(0)];
  const findings: Array<Finding> = [];
  const { parsed } = skill;
  if (parsed?.ok === true) {
    const vendored = metadataUpstream(parsed.value) !== undefined;
    findings.push(
      ...parsed.duplicateKeys.map((duplicate) =>
        warn(
          "duplicate-key",
          `frontmatter repeats a key (${duplicate}); omp reads only the last value`,
        ),
      ),
      ...nameFindings(basename(dir), parsed.value),
      ...descriptionFindings(parsed.value, parsed.document, vendored),
      ...updatedFindings(parsed.value, vendored, nowMillis),
    );
  } else if (parsed !== undefined) {
    findings.push(fail("frontmatter", `invalid YAML frontmatter: ${parsed.error}`));
  }
  findings.push(...bodyFindings(skill.bodyLineCount));
  return findings;
}

export function frontFindings(dir: string, content: string, nowMillis: number): Array<Finding> {
  return frontFindingsOf(dir, parseSkill(content), nowMillis);
}

export const NESTED_REFERENCES: Finding = fail(
  "references",
  "references/ must stay one level deep (agentskills.io: avoid deep reference chains)",
);

export function slopFindingsOf(skill: ParsedSkill): Array<Finding> {
  return skill.slop > 0
    ? [warn("slop", `${skill.slop} slop word(s) in prose (comprehensive/robust/elegant/seamless)`)]
    : [];
}

export function slopFindings(content: string): Array<Finding> {
  return slopFindingsOf(parseSkill(content));
}

export const scoreLine = (score: number): string => `  score: ${score}/16 (docks rubric; aim 14+)`;

export const walkSkillFiles = Effect.fn("skills.walkSkillFiles")(function* (root: string) {
  const files = yield* SkillFiles;
  const out: Array<string> = [];
  const walk: (folder: string) => Effect.Effect<void, FileError> = Effect.fnUntraced(
    function* (folder) {
      const entries = yield* files
        .readFolder(folder)
        .pipe(
          Effect.catchTag("FileError", (error) =>
            error.code === "ENOENT" ? Effect.succeed([]) : Effect.fail(error),
          ),
        );
      for (const entry of entries) {
        if (entry.name === "node_modules") continue;
        const full = join(folder, entry.name);
        if (entry.isDirectory) yield* walk(full);
        else if (entry.name === "SKILL.md") out.push(full);
      }
    },
  );
  yield* walk(root);
  return out.sort();
});

export interface ScoreRow {
  readonly name: string;
  readonly score: number;
}

export const scoreFolder = Effect.fn("skills.scoreFolder")(function* (
  root: string,
  nowMillis: number,
  onRow: (row: ScoreRow) => Effect.Effect<void>,
) {
  const files = yield* SkillFiles;
  for (const name of (yield* files.readFolder(root)).map((entry) => entry.name).sort()) {
    const folder = join(root, name);
    if (!(yield* files.isDirectory(folder))) continue;
    const file = join(folder, "SKILL.md");
    if (!(yield* files.exists(file))) continue;
    yield* onRow({ name, score: scoreSkill(yield* files.readFile(file), nowMillis) });
  }
});
