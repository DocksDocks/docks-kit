import { expect, it } from "vitest";

import { parseOptions } from "../../../src/plan/args";

const RULES = { "--title": {}, "--goal": {} };

it("takes a value that starts with -- when the command has no option of that name", () => {
  const flags = parseOptions(["--title", "--dry-run support", "--goal", "--print"], RULES);
  expect(flags.values).toStrictEqual(
    new Map([
      ["--title", "--dry-run support"],
      ["--goal", "--print"],
    ]),
  );
});
