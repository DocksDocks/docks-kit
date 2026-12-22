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

export const COMMANDS = [
  syncCommand,
  updateCommand,
  toolchainCommand,
  docsCommand,
  scratchCommand,
  tidyCommand,
  planCommand,
  agentDocsCommand,
  skillCommand,
  testsCommand,
  telemetryCommand,
] as const;
