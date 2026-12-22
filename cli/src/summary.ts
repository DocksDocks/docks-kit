export const FAST = "fast";
export const ULTRAFAST = "ultrafast";

export const TIER_FLAGS: ReadonlyArray<string> = [`--${FAST}`, `--${ULTRAFAST}`];

export const TIER_USAGE = `docks-kit [--${FAST} | --${ULTRAFAST}]`;

export const TIER_CONFLICT = `Pass either --${FAST} or --${ULTRAFAST}, not both`;

export const TIER_WITH_WIZARD = `--wizard cannot run a root tier toggle; run docks-kit --${FAST} or docks-kit --${ULTRAFAST} directly`;

export const SUMMARY_ENTRIES = [
  { name: "sync", operands: "[--dry-run]", summary: "deploy the SoT to this machine" },
  {
    name: "update",
    operands: "[--no-sync]",
    summary: "self-update the kit, then sync a full install",
  },
  {
    name: "toolchain",
    operands: "[check|ensure|outdated]",
    summary: "verified-version floors",
  },
  { name: "docs", operands: "[topic]", summary: "self-documentation" },
  { rootTierFlags: true },
  {
    name: "scratch",
    operands: "new|remove",
    summary: "agent temporary files and directories",
  },
  {
    name: "tidy",
    operands: "[--apply] [--repo <path>] [--report]",
    summary: "remove safe agent leftovers",
  },
  {
    name: "plan",
    operands: "<command> [...]",
    summary: "GitHub-issue plan records (plan-manager helper)",
  },
  {
    name: "agent-docs",
    operands: "<helper> <command> [...]",
    summary: "agent-doc checks (agent-first-setup helpers)",
  },
  {
    name: "skill",
    operands: "guard|score [...]",
    summary: "SKILL.md validator and rubric score (write-skill helpers)",
  },
  {
    name: "tests",
    operands: "guard <path>...",
    summary: "refused Vitest and Bun test forms (tests helper)",
  },
  {
    name: "telemetry",
    operands: "on|off|status",
    summary: "local review telemetry (off by default)",
  },
] as const;

const SUMMARY_COLUMN = 42;

const summaryLine = (usage: string, summary: string): string =>
  `  ${`docks-kit ${usage}`.padEnd(SUMMARY_COLUMN - 1)} ${summary}`;

export const SUMMARY: ReadonlyArray<string> = [
  "docks-kit — portable AI coding agent config kit",
  "",
  ...SUMMARY_ENTRIES.map((row) =>
    "name" in row
      ? summaryLine(`${row.name} ${row.operands}`, row.summary)
      : summaryLine(
          `--${FAST} | --${ULTRAFAST}`,
          "toggle omp fast or ultrafast mode for OpenAI/Codex models",
        ),
  ),
  "",
  "Run 'docks-kit --help' for full option listings (also: --wizard, --completions).",
];

export const SUMMARY_TEXT = `${SUMMARY.join("\n")}\n`;
