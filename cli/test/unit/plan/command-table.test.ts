import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { PLAN_COMMANDS } from "../../../src/plan/commands";
import { CONTRACT_REFERENCES } from "../../lib/contractFiles";

it("the helper command table of the plan contract has a row for each plan command and no other", () => {
  const contract = readFileSync(join(CONTRACT_REFERENCES, "plan-contract.md"), "utf8");
  const section =
    contract.split(/^## /m).find((part) => part.startsWith("Helper commands and output\n")) ?? "";
  const named = section.split("\n").flatMap((line) => /^\| `([a-z-]+)[ `]/.exec(line)?.[1] ?? []);
  expect([...new Set(named)].sort()).toStrictEqual([...PLAN_COMMANDS].sort());
});
