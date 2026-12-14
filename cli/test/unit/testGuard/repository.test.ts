import { expect, it } from "vitest";

import { runCli } from "../../lib/cliEntry";
import { REPO_DIR } from "../../lib/goldenResources";

it("the repository tests hold no form that the guard refuses", () => {
  const result = runCli(
    ["tests", "guard", "cli/test/unit", ".agents/skills/review-benchmark/tests"],
    {
      cwd: REPO_DIR,
      env: process.env,
    },
  );
  expect(result).toEqual({ status: 0, stdout: expect.any(String), stderr: "" });
  expect(result.stdout).toMatch(/^tests guard: checked \d+ test file\(s\), 0 finding\(s\)\n$/);
});
