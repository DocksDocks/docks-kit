import { agentDocsCommand } from "./agentDocs";
import { docsCommand } from "./docs";
import { planCommand } from "./plan";
import { scratchCommand } from "./scratch";
import { skillCommand } from "./skill";
import { syncCommand } from "./sync";
import { telemetryCommand } from "./telemetry";
import { testsCommand } from "./tests";
import { tidyCommand } from "./tidy";
import { toolchainCommand } from "./toolchain";
import { updateCommand } from "./update";

export const SUMMARY_ROWS = [
  { command: syncCommand, operands: "[--dry-run]", summary: "deploy the SoT to this machine" },
  {
    command: updateCommand,
    operands: "[--no-sync]",
    summary: "self-update the kit, then sync a full install",
  },
  {
    command: toolchainCommand,
    operands: "[check|ensure|outdated]",
    summary: "verified-version floors",
  },
  { command: docsCommand, operands: "[topic]", summary: "self-documentation" },
  { rootTierFlags: true },
  {
    command: scratchCommand,
    operands: "new|remove",
    summary: "agent temporary files and directories",
  },
  {
    command: tidyCommand,
    operands: "[--apply] [--repo <path>] [--report]",
    summary: "remove safe agent leftovers",
  },
  {
    command: planCommand,
    operands: "<command> [...]",
    summary: "GitHub-issue plan records (plan-manager helper)",
  },
  {
    command: agentDocsCommand,
    operands: "<helper> <command> [...]",
    summary: "agent-doc checks (agent-first-setup helpers)",
  },
  {
    command: skillCommand,
    operands: "guard|score [...]",
    summary: "SKILL.md validator and rubric score (write-skill helpers)",
  },
  {
    command: testsCommand,
    operands: "guard <path>...",
    summary: "refused Vitest and Bun test forms (tests helper)",
  },
  {
    command: telemetryCommand,
    operands: "on|off|status",
    summary: "local review telemetry (off by default)",
  },
] as const;

export const COMMANDS = SUMMARY_ROWS.flatMap((row) => ("command" in row ? [row.command] : []));
