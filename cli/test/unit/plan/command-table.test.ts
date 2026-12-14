import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { PLAN_COMMANDS } from "../../../src/plan/commands";
import { CONTRACT_REFERENCES } from "../../lib/contractFiles";

const sortedFlags = (flags: Iterable<string>): Array<string> => [...flags].sort();

it("the helper command table of the plan contract names each plan command with the flags that its parser reads", () => {
  const contract = readFileSync(join(CONTRACT_REFERENCES, "plan-contract.md"), "utf8");
  const section =
    contract.split(/^## /m).find((part) => part.startsWith("Helper commands and output\n")) ?? "";
  const table = new Map<string, Set<string>>();
  for (const line of section.split("\n")) {
    const command = /^\| `([a-z-]+)[ `]/.exec(line)?.[1];
    if (command === undefined) continue;
    const flags = table.get(command) ?? new Set<string>();
    const commandCell = line.slice(0, line.indexOf(" | "));
    for (const [flag] of commandCell.matchAll(/--[a-z][a-z-]*/g)) flags.add(flag);
    table.set(command, flags);
  }
  expect(
    Object.fromEntries([...table].map(([command, flags]) => [command, sortedFlags(flags)])),
  ).toStrictEqual(
    Object.fromEntries([...PLAN_COMMANDS].map(([command, flags]) => [command, sortedFlags(flags)])),
  );
});
