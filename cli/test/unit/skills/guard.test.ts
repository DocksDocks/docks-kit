import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { FileError } from "../../../src/fileOperation";
import { SkillFiles } from "../../../src/skills/files";
import {
  frontFindings,
  frontFindingsOf,
  slopFindings,
  slopFindingsOf,
  walkSkillFiles,
} from "../../../src/skills/guard";
import { parseSkill, scoreSkill, scoreSkillOf } from "../../../src/skills/rubric";

import { expectRun, fixture } from "../../lib/cliHarness";
import {
  RECENT,
  SKILLS_HOST_SUPPORTED,
  bodyLines,
  bodyWarning,
  daysAgo,
  failed,
  passed,
  run,
  scoreLine,
  skillText,
} from "../../lib/skills/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const DESCRIPTION_WARNING = (length: number): string =>
  `description is ${length} chars (>500 crowds the aggregate listing budget)`;
const NODE_FAIL =
  "  FAIL: description must be a plain, quoted, or block scalar string (no YAML alias, anchor, or tag)";

// Ported from DocksDocks/docks scripts/tests/author-tooling.mjs (testSkillGuardValidateRules). The validator has no
// `anthropic`/`claude` name rule and no angle-bracket description rule, gives the agentskills.io reason for the body
// line target, and measures the description as YAML reads it. The docks fixtures set metadata.updated to 2026-07-20;
// these set a date 30 days back, so the output does not change with the day of the run.
const portedFrontmatter = (name: string, description: ReadonlyArray<string>): Array<string> => [
  `name: ${name}`,
  ...description,
  "user-invocable: false",
  "metadata:",
  `  updated: "${RECENT}"`,
];

const text = (n: number): string => `Use when ${"x".repeat(n - 9)}`;
const word = (n: number): string => "y".repeat(n);
const indent = (lines: ReadonlyArray<string>): Array<string> =>
  lines.map((l) => (l === "" ? "" : `  ${l}`));

type LengthRow = {
  readonly name: string;
  readonly description: ReadonlyArray<string>;
  readonly length: number;
  /** The warnings between the length warning and the body warning. */
  readonly warnings?: ReadonlyArray<string>;
  readonly points: number;
};

const LENGTHS: ReadonlyArray<LengthRow> = [
  {
    name: "literal-clip",
    description: ["description: |", ...indent([text(100), ...Array<string>(10).fill(word(100))])],
    length: 1111,
    points: 5,
  },
  {
    name: "literal-strip",
    description: [
      "description: |-",
      ...indent([text(100), ...Array<string>(9).fill(word(100)), word(14)]),
    ],
    length: 1024,
    points: 5,
  },
  {
    name: "literal-indicator",
    description: [
      "description: |2-",
      `    ${text(100)}`,
      ...Array<string>(4).fill(`    ${word(100)}`),
    ],
    length: 514,
    warnings: ["  WARN: description should start with 'Use when'"],
    points: 4,
  },
  {
    name: "literal-keep",
    description: [
      "description: |+",
      ...indent([text(101), ...Array<string>(9).fill(word(101))]),
      "",
      "",
      "",
      "",
      "",
    ],
    length: 1025,
    points: 5,
  },
  {
    name: "folded-blank",
    description: [
      "description: >",
      ...indent([text(101), ...Array.from({ length: 9 }, () => ["", word(101)]).flat()]),
    ],
    length: 1020,
    points: 5,
  },
  {
    name: "folded-strip",
    description: [
      "description: >-",
      ...indent([text(101), ...Array<string>(8).fill(word(101)), word(107)]),
    ],
    length: 1025,
    points: 5,
  },
  {
    name: "folded-more-indented",
    description: ["description: >", ...indent([text(500), `  ${word(20)}`, word(500)])],
    length: 1025,
    points: 5,
  },
  {
    name: "double-quoted",
    description: [
      `description: "${text(500)}`,
      ...indent([word(500), `say \\"hi\\" ${word(30)}"`]),
    ],
    length: 1041,
    points: 5,
  },
  {
    name: "double-escaped-break",
    description: [`description: "${text(500)}\\`, ...indent([`${word(524)}"`])],
    length: 1024,
    points: 5,
  },
  {
    name: "double-one-line",
    description: [`description: "${text(1000)} \\"${word(20)}\\""`],
    length: 1023,
    points: 5,
  },
  {
    name: "single-quoted",
    description: [`description: '${text(500)} it''s`, "", ...indent([`${word(520)}'`])],
    length: 1026,
    points: 5,
  },
  {
    name: "plain-multi-line",
    description: [`description: ${text(600)}`, ...indent([word(500)])],
    length: 1101,
    points: 5,
  },
  {
    name: "plain-next-line",
    description: ["description:", ...indent([text(600), word(500)])],
    length: 1101,
    points: 5,
  },
];

type NodeRow = {
  readonly name: string;
  readonly description: ReadonlyArray<string>;
  readonly bad: boolean;
  readonly points: number;
};

const NODES: ReadonlyArray<NodeRow> = [
  {
    name: "alias",
    description: [`summary: &text "${text(100)}"`, "description: *text"],
    bad: true,
    points: 7,
  },
  {
    name: "alias-next-line",
    description: [`summary: &text "${text(100)}"`, "description:", "  *text"],
    bad: true,
    points: 7,
  },
  {
    name: "merge-key",
    description: ["base: &base", `  description: "${text(100)}"`, "<<: *base"],
    bad: true,
    points: 3,
  },
  { name: "anchor", description: [`description: &a ${text(100)}`], bad: true, points: 7 },
  { name: "tag", description: [`description: !!str ${text(100)}`], bad: true, points: 7 },
  {
    name: "tag-next-line",
    description: ["description:", `  !!str ${text(100)}`],
    bad: true,
    points: 7,
  },
  { name: "plain", description: [`description: ${text(100)}`], bad: false, points: 7 },
  { name: "quoted", description: [`description: "${text(100)} & more"`], bad: false, points: 7 },
  {
    name: "block",
    description: ["description: >-", `  ${text(100)}`, "  *not an alias"],
    bad: false,
    points: 7,
  },
];

describe.skipIf(!SKILLS_HOST_SUPPORTED)(
  "skill guard (ported)",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("passes skills named claude-* and anthropic-* with a <placeholder> and an arrow in the description (docks author-tooling.mjs:751)", () => {
      const description = [
        "description: Use when a test passes a <placeholder> and an arrow -> to the validator. Not for real work.",
      ];
      const fx = fixture({
        git: false,
        files: {
          "skills/claude-probe/SKILL.md": skillText(
            portedFrontmatter("claude-probe", description),
            ["# claude-probe"],
          ),
          "skills/anthropic-probe/SKILL.md": skillText(
            portedFrontmatter("anthropic-probe", description),
            ["# anthropic-probe"],
          ),
        },
      });
      expectRun(run("guard", ["skills"], fx), 0, [
        "== skills/anthropic-probe",
        `  WARN: ${bodyWarning(1)}`,
        scoreLine(7),
        "== skills/claude-probe",
        `  WARN: ${bodyWarning(1)}`,
        scoreLine(7),
        passed(2, 2),
      ]);
    });

    // docks author-tooling.mjs:811
    it.each(LENGTHS)(
      "measures the $name description as YAML reads it: $length chars (docks author-tooling.mjs:811)",
      ({ name, description, length, warnings = [], points }) => {
        const fx = fixture({
          git: false,
          files: {
            [`lengths/${name}/SKILL.md`]: skillText(portedFrontmatter(name, description), [
              `# ${name}`,
            ]),
          },
        });
        const over = length > 1024;
        const warns = [
          `  WARN: ${DESCRIPTION_WARNING(length)}`,
          ...warnings,
          `  WARN: ${bodyWarning(1)}`,
        ];
        expectRun(run("guard", [`lengths/${name}`], fx), over ? 1 : 0, [
          `== lengths/${name}`,
          ...(over ? [`  FAIL: description exceeds 1024 chars (${length})`] : []),
          ...warns,
          scoreLine(points),
          over ? failed(1, warns.length, 1) : passed(1, warns.length),
        ]);
      },
    );

    it.each(NODES)(
      "$name: a YAML alias, anchor, tag, or merge key fails: $bad (docks author-tooling.mjs:851)",
      ({ name, description, bad, points }) => {
        const fx = fixture({
          git: false,
          files: {
            [`nodes/${name}/SKILL.md`]: skillText(portedFrontmatter(name, description), [
              `# ${name}`,
            ]),
          },
        });
        expectRun(run("guard", [`nodes/${name}`], fx), bad ? 1 : 0, [
          `== nodes/${name}`,
          ...(bad ? [NODE_FAIL] : []),
          `  WARN: ${bodyWarning(1)}`,
          scoreLine(points),
          bad ? failed(1, 1, 1) : passed(1, 1),
        ]);
      },
    );
  },
);

// The validator rules, one planted skill per rule. The base skill passes without a warning and scores 9: Use when
// (2), a description of 1-500 characters (2), a recent metadata.updated (1), no slop word (2), and 80 body lines (2).
const BASE_FRONTMATTER = [
  "name: probe",
  "description: Use when probing the validator.",
  "user-invocable: false",
  "metadata:",
  `  updated: "${RECENT}"`,
];
const BASE_BODY = bodyLines(80);
const BASE_POINTS = 9;

/** The base frontmatter with the line that starts with `field` replaced by `lines` (removed when empty). */
const replaced = (field: string, ...lines: ReadonlyArray<string>): Array<string> => {
  const at = BASE_FRONTMATTER.findIndex((l) => l.startsWith(field));
  return [...BASE_FRONTMATTER.slice(0, at), ...lines, ...BASE_FRONTMATTER.slice(at + 1)];
};

type FailRow = {
  readonly label: string;
  /** The SKILL.md text, or the skill folder's files relative to it. */
  readonly files: Readonly<Record<string, string>>;
  readonly dir?: string;
  readonly dirs?: ReadonlyArray<string>;
  /** Fully formatted diagnostics in emission order. */
  readonly lines: ReadonlyArray<string>;
  readonly fails: number;
  readonly warns: number;
  readonly points: number;
};
const plant = (
  frontmatter: ReadonlyArray<string>,
  body: ReadonlyArray<string> = BASE_BODY,
): Readonly<Record<string, string>> => ({ "SKILL.md": skillText(frontmatter, body) });

const DUPLICATE_KEY =
  "frontmatter repeats a key (Map keys must be unique at line 6, column 1); omp reads only the last value";
const ANCHORED_DESCRIPTION = '"description": &d Use when probing the validator.';

const FAILS: ReadonlyArray<FailRow> = [
  {
    label: "last duplicate description has an anchor",
    files: plant([...BASE_FRONTMATTER, ANCHORED_DESCRIPTION]),
    lines: [`  WARN: ${DUPLICATE_KEY}`, NODE_FAIL],
    fails: 1,
    warns: 1,
    points: BASE_POINTS,
  },
  {
    label: "no opening frontmatter fence",
    files: { "SKILL.md": `${[...BASE_FRONTMATTER, "---", ...BASE_BODY].join("\n")}\n` },
    lines: [
      "  FAIL: the file must start with the YAML frontmatter fence ---",
      `  WARN: ${bodyWarning(0)}`,
    ],
    fails: 1,
    warns: 1,
    points: 2,
  },
  {
    label: "a frontmatter fence that is not closed",
    files: { "SKILL.md": `${["---", ...BASE_FRONTMATTER, ...BASE_BODY].join("\n")}\n` },
    lines: ["  FAIL: the frontmatter fence is not closed", `  WARN: ${bodyWarning(0)}`],
    fails: 1,
    warns: 1,
    points: 2,
  },
  {
    label: "a front matter that is not valid YAML",
    files: plant(replaced("description:", "description: Use when: probing")),
    lines: [
      "  FAIL: invalid YAML frontmatter: Nested mappings are not allowed in compact mappings at line 2, column 14",
    ],
    fails: 1,
    warns: 0,
    points: 4,
  },
  {
    label: "a name that is not lower-case hyphen-case",
    dir: "Probe_One",
    files: plant(replaced("name:", "name: Probe_One")),
    lines: ["  FAIL: name 'Probe_One' must be lowercase hyphen-case"],
    fails: 1,
    warns: 0,
    points: BASE_POINTS,
  },
  {
    label: "a name of 65 characters",
    dir: "a".repeat(65),
    files: plant(replaced("name:", `name: ${"a".repeat(65)}`)),
    lines: ["  FAIL: name exceeds 64 chars (65)"],
    fails: 1,
    warns: 0,
    points: BASE_POINTS,
  },
  {
    label: "a name that differs from its folder",
    files: plant(replaced("name:", 'name: "other"')),
    lines: ["  FAIL: name 'other' must match directory 'probe'"],
    fails: 1,
    warns: 0,
    points: BASE_POINTS,
  },
  {
    label: "a name of only spaces",
    files: plant(replaced("name:", 'name: "  "')),
    lines: [
      "  FAIL: name '  ' must be lowercase hyphen-case",
      "  FAIL: name '  ' must match directory 'probe'",
    ],
    fails: 2,
    warns: 0,
    points: BASE_POINTS,
  },
  {
    label: "a name that YAML reads as a number",
    files: plant(replaced("name:", "name: 123")),
    lines: ["  FAIL: name '123' must match directory 'probe'"],
    fails: 1,
    warns: 0,
    points: BASE_POINTS,
  },
  ...(
    [
      ["null", "description: null", 5],
      ["~", "description: ~", 5],
      ["only spaces", 'description: "   "', 7],
    ] as const
  ).map(([kind, line, points]): FailRow => ({
    label: `a description of ${kind}`,
    files: plant(replaced("description:", line)),
    lines: ["  FAIL: description must be non-empty"],
    fails: 1,
    warns: 0,
    points,
  })),
  ...(
    [
      ["true", "boolean"],
      ["123", "number"],
      ["{}", "mapping"],
      ["[a, b]", "list"],
    ] as const
  ).map(([value, kind]): FailRow => ({
    label: `a description of ${value}`,
    files: plant(replaced("description:", `description: ${value}`)),
    lines: [
      `  FAIL: description must be a YAML string; omp reads a ${kind} as no description — quote it`,
    ],
    fails: 1,
    warns: 0,
    points: 5,
  })),
  {
    label: "an empty description",
    files: plant(replaced("description:", "description:")),
    lines: ["  FAIL: description must be non-empty"],
    fails: 1,
    warns: 0,
    points: 5,
  },
  {
    label: "no description line",
    files: plant(replaced("description:")),
    lines: ["  FAIL: description must be non-empty"],
    fails: 1,
    warns: 0,
    points: 5,
  },
  {
    label: "a description of 1025 characters",
    files: plant(replaced("description:", `description: ${text(1025)}`)),
    lines: [
      "  FAIL: description exceeds 1024 chars (1025)",
      `  WARN: ${DESCRIPTION_WARNING(1025)}`,
    ],
    fails: 1,
    warns: 1,
    points: 7,
  },
  {
    label: "a plain description with a # comment",
    files: plant(replaced("description:", "description: Use when probing # the validator.")),
    lines: [
      "  FAIL: unquoted description contains '#' — quote it (YAML reads ' #' as the start of a comment)",
    ],
    fails: 1,
    warns: 0,
    points: BASE_POINTS,
  },
  {
    label: "a body of 501 lines",
    files: plant(BASE_FRONTMATTER, bodyLines(501)),
    lines: [
      "  FAIL: body is 501 lines (hard cap 500) — extract detail into references/",
      `  WARN: ${bodyWarning(501)}`,
    ],
    fails: 1,
    warns: 1,
    points: 7,
  },
  {
    label: "a folder inside references/",
    files: { ...plant(BASE_FRONTMATTER), "references/deep/a.md": "# a\n" },
    lines: [
      "  FAIL: references/ must stay one level deep (agentskills.io: avoid deep reference chains)",
    ],
    fails: 1,
    warns: 0,
    points: BASE_POINTS,
  },
];

type WarnRow = {
  readonly label: string;
  readonly frontmatter?: ReadonlyArray<string>;
  readonly body?: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly points: number;
};

const WARNS: ReadonlyArray<WarnRow> = [
  {
    label: "a key given twice, which omp reads as its last value",
    frontmatter: [...BASE_FRONTMATTER, "name: probe"],
    warnings: [DUPLICATE_KEY],
    points: BASE_POINTS,
  },
  {
    label: "earlier duplicate description has an anchor",
    frontmatter: [
      ...replaced("description:", ANCHORED_DESCRIPTION),
      "description: Use when checking the final value.",
    ],
    warnings: [DUPLICATE_KEY],
    points: BASE_POINTS,
  },
  ...["yes", "2026-12-14"].map((value): WarnRow => ({
    label: `a description of ${value}, which YAML and omp read as text`,
    frontmatter: replaced("description:", `description: ${value}`),
    warnings: ["description should start with 'Use when'"],
    points: 7,
  })),
  {
    label: "a description of 501 characters",
    frontmatter: replaced("description:", `description: ${text(501)}`),
    warnings: [DESCRIPTION_WARNING(501)],
    points: 8,
  },
  {
    label: "a description that does not start with Use when",
    frontmatter: replaced("description:", "description: Probes the validator; use when testing."),
    warnings: ["description should start with 'Use when'"],
    points: 7,
  },
  {
    label: "an upstream skill whose description lacks Use when",
    frontmatter: [
      ...replaced("description:", "description: Probes the validator."),
      "  upstream:",
      "    repo: example/probe",
    ],
    warnings: ["description should contain 'Use when'"],
    points: 7,
  },
  {
    label: "a flow-form metadata.upstream skill whose description lacks Use when",
    frontmatter: [
      "name: probe",
      "description: Probes the validator.",
      `metadata: { upstream: { repo: example/probe, vendored_at: "${RECENT}" } }`,
    ],
    warnings: ["description should contain 'Use when'"],
    points: 7,
  },
  {
    label: "a top-level upstream, which does not make a skill vendored",
    frontmatter: [
      ...replaced("description:", "description: Probes the validator; use when testing."),
      "upstream:",
      "  repo: example/probe",
    ],
    warnings: ["description should start with 'Use when'"],
    points: 7,
  },
  {
    label: "no metadata.updated",
    frontmatter: BASE_FRONTMATTER.slice(0, 3),
    warnings: ["metadata.updated missing (YYYY-MM-DD)"],
    points: 8,
  },
  {
    label: "a metadata.updated 181 days old",
    frontmatter: replaced("  updated:", `  updated: "${daysAgo(181)}"`),
    warnings: ["metadata.updated is 181d old (>180d reads stale)"],
    points: 8,
  },
  { label: "a body of 79 lines", body: bodyLines(79), warnings: [bodyWarning(79)], points: 7 },
  { label: "a body of 311 lines", body: bodyLines(311), warnings: [bodyWarning(311)], points: 7 },
  {
    label: "slop words on two lines",
    body: ["A robust check.", "A seamless and elegant check.", ...bodyLines(78)],
    warnings: ["2 slop word(s) in prose (comprehensive/robust/elegant/seamless)"],
    points: 7,
  },
];

describe.skipIf(!SKILLS_HOST_SUPPORTED)("skill guard rules", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("passes the base skill without a warning, as a skill folder and as a root", () => {
    const fx = fixture({
      git: false,
      files: { "skills/probe/SKILL.md": skillText(BASE_FRONTMATTER, BASE_BODY) },
    });
    const lines = ["== skills/probe", scoreLine(BASE_POINTS), passed(1, 0)];
    expectRun(run("guard", ["skills/probe"], fx), 0, lines);
    expectRun(run("guard", ["skills"], fx), 0, lines);
    expectRun(run("guard", ["--strict", "skills"], fx), 0, lines);
  });

  it.each(FAILS)("FAIL: $label", ({ files, dir = "probe", lines, fails, warns, points }) => {
    const fx = fixture({
      git: false,
      files: Object.fromEntries(
        Object.entries(files).map(([path, body]) => [`skills/${dir}/${path}`, body]),
      ),
    });
    expectRun(run("guard", [`skills/${dir}`], fx), 1, [
      `== skills/${dir}`,
      ...lines,
      scoreLine(points),
      failed(fails, warns, 1),
    ]);
  });

  for (const {
    label,
    frontmatter = BASE_FRONTMATTER,
    body = BASE_BODY,
    warnings,
    points,
  } of WARNS) {
    it(`WARN and FAIL(strict): ${label}`, () => {
      const fx = fixture({
        git: false,
        files: { "skills/probe/SKILL.md": skillText(frontmatter, body) },
      });
      expectRun(run("guard", ["skills/probe"], fx), 0, [
        "== skills/probe",
        ...warnings.map((w) => `  WARN: ${w}`),
        scoreLine(points),
        passed(1, warnings.length),
      ]);
      expectRun(run("guard", ["skills/probe", "--strict"], fx), 1, [
        "== skills/probe",
        ...warnings.map((w) => `  FAIL(strict): ${w}`),
        scoreLine(points),
        failed(warnings.length, 0, 1),
      ]);
    });
  }

  it("an upstream skill with Use when inside its description and no metadata.updated gets no warning", () => {
    const fx = fixture({
      git: false,
      files: {
        "skills/probe/SKILL.md": skillText(
          [
            "name: probe",
            "description: Probes the validator; use when testing.",
            "user-invocable: true",
            "metadata:",
            "  upstream:",
            `    vendored_at: "${RECENT}"`,
          ],
          BASE_BODY,
        ),
      },
    });
    expectRun(run("guard", ["skills/probe"], fx), 0, [
      "== skills/probe",
      scoreLine(9),
      passed(1, 0),
    ]);
  });

  it("a skill with an empty name takes the folder name", () => {
    const fx = fixture({
      git: false,
      files: { "skills/probe/SKILL.md": skillText(replaced("name:", 'name: ""'), BASE_BODY) },
    });
    expectRun(run("guard", ["skills/probe"], fx), 0, [
      "== skills/probe",
      scoreLine(BASE_POINTS),
      passed(1, 0),
    ]);
  });

  it("a skill without a name line takes the folder name, and a metadata.updated that is no date gets no warning", () => {
    const fx = fixture({
      git: false,
      files: {
        "skills/probe/SKILL.md": skillText(
          [...replaced("name:").slice(0, -1), '  updated: "2026-13-45"'],
          BASE_BODY,
        ),
        "skills/probe/references/a.md": "# a\n",
      },
    });
    expectRun(run("guard", ["skills/probe"], fx), 0, [
      "== skills/probe",
      scoreLine(8),
      passed(1, 0),
    ]);
  });

  it("walks a root in sorted path order into nested folders and skips node_modules", () => {
    const planted = (name: string): string =>
      skillText(replaced("name:", `name: ${name}`), BASE_BODY);
    const fx = fixture({
      git: false,
      files: {
        "skills/beta/SKILL.md": planted("beta"),
        "skills/alpha/SKILL.md": planted("alpha"),
        "skills/group/nested/SKILL.md": planted("nested"),
        "skills/node_modules/hidden/SKILL.md": planted("hidden"),
      },
    });
    expectRun(run("guard", ["skills"], fx), 0, [
      "== skills/alpha",
      scoreLine(BASE_POINTS),
      "== skills/beta",
      scoreLine(BASE_POINTS),
      "== skills/group/nested",
      scoreLine(BASE_POINTS),
      passed(3, 0),
    ]);
  });

  it("a root without a skill and a path that is no folder fail on stderr, and the counts add up across arguments", () => {
    const fx = fixture({
      git: false,
      files: {
        "skills/probe/SKILL.md": skillText(
          replaced("description:", "description: Probes the validator; use when testing."),
          BASE_BODY,
        ),
        "notes.txt": "notes\n",
      },
      dirs: ["empty"],
    });
    const result = run("guard", ["skills/probe", "empty", "missing", "notes.txt"], fx);
    expectRun(
      result,
      1,
      [
        "== skills/probe",
        "  WARN: description should start with 'Use when'",
        scoreLine(7),
        failed(3, 1, 1),
      ],
      "FAIL: no SKILL.md found under empty\nFAIL: not a directory: missing\nFAIL: not a directory: notes.txt\n",
    );
  });

  it("an argument that starts with -- other than --strict is a path", () => {
    const fx = fixture({ git: false });
    expectRun(
      run("guard", ["--per-file"], fx),
      1,
      [failed(1, 0, 0)],
      "FAIL: not a directory: --per-file\n",
    );
  });

  it("matches direct frontFindings, slopFindings, and scoreSkill against parseSkill delegates", () => {
    const now = Date.now();
    const singleSlop = skillText(BASE_FRONTMATTER, ["A robust check.", ...bodyLines(79)]);
    const samples = [
      skillText(BASE_FRONTMATTER, BASE_BODY),
      singleSlop,
      skillText(replaced("description:", "description: Use when: probing"), bodyLines(10)),
      `${[...BASE_FRONTMATTER, "---", ...BASE_BODY].join("\n")}\n`,
    ];
    for (const content of samples) {
      const parsed = parseSkill(content);
      expect(frontFindingsOf("skills/probe", parsed, now)).toEqual(
        frontFindings("skills/probe", content, now),
      );
      expect(slopFindingsOf(parsed)).toEqual(slopFindings(content));
      expect(scoreSkillOf(parsed, now)).toBe(scoreSkill(content, now));
    }
    expect(slopFindings(singleSlop)).toEqual([
      {
        level: "warn",
        rule: "slop",
        message: "1 slop word(s) in prose (comprehensive/robust/elegant/seamless)",
      },
    ]);
    expect(scoreSkill(singleSlop, now)).toBe(BASE_POINTS - 1);
  });

  it("walkSkillFiles propagates permission and IO FileErrors while treating ENOENT as empty", async () => {
    const makeLayer = (
      readFolder: (
        folder: string,
      ) => Effect.Effect<
        ReadonlyArray<{ readonly name: string; readonly isDirectory: boolean }>,
        FileError
      >,
    ) =>
      Layer.succeed(
        SkillFiles,
        SkillFiles.of({
          exists: () => Effect.succeed(true),
          isDirectory: () => Effect.succeed(true),
          readFolder,
          readFile: () => Effect.succeed(""),
          workingFolder: Effect.succeed("/tmp"),
        }),
      );

    for (const code of ["EACCES", "EIO"] as const) {
      const exit = await Effect.runPromiseExit(
        walkSkillFiles("skills").pipe(
          Effect.provide(
            makeLayer((folder) =>
              folder === "skills"
                ? Effect.succeed([{ name: "locked", isDirectory: true }])
                : Effect.fail(new FileError({ message: `${code}: failed '${folder}'`, code })),
            ),
          ),
        ),
      );
      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({
        error: { _tag: "FileError", code },
      });
    }

    const missing = await Effect.runPromise(
      walkSkillFiles("skills").pipe(
        Effect.provide(
          makeLayer(() =>
            Effect.fail(new FileError({ message: "ENOENT: missing 'skills'", code: "ENOENT" })),
          ),
        ),
      ),
    );
    expect(missing).toEqual([]);
  });
});
