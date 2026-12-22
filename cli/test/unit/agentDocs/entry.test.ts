import { describe, expect, it } from "vitest";

import {
  AGENT_DOCS_HOST_SUPPORTED,
  BASE,
  VERIFY_SKILL,
  expectRun,
  expectUsage,
  fixture,
  runCliHelper,
} from "../../lib/agentDocs/harness";
import { outputText, runCli } from "../../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// The suites compare decoded output, so the decode must keep every byte: a leading byte-order mark that a helper
// printed must reach the comparison, and a byte that is not UTF-8 must fail the case.
describe("agent-docs output text", () => {
  it("keeps a leading UTF-8 byte-order mark", () => {
    expect(outputText(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]))).toBe("\uFEFFa\n");
  });

  it("refuses a byte that is not UTF-8", () => {
    expect(() => outputText(Buffer.from([0x61, 0xff]))).toThrow(TypeError);
  });
});

describe.skipIf(!AGENT_DOCS_HOST_SUPPORTED)(
  "agent-docs CLI subprocess smoke",
  { timeout: SPAWN_TIMEOUT_MS },
  () => {
    it("parses argv, stdout, stderr, and exit codes across subcommands", () => {
      const fx = fixture(BASE);
      expectRun(runCliHelper("pr-template", ["detect"], fx), 0, [
        "pull-request template: .github/pull_request_template.md (file)",
      ]);
      expectRun(
        runCliHelper(
          "verify-skill",
          ["detect"],
          fixture({ files: { ".agents/skills/verify/SKILL.md": VERIFY_SKILL } }),
        ),
        0,
        ["verify skill: present"],
      );
      expectRun(runCliHelper("agent-first", ["check"], fx), 0, []);
      expectUsage(runCliHelper("agent-first", ["bogus"], fx), "agent-first");
      expectRun(
        runCli(["agent-docs", "unknown"], { cwd: fx.dir, env: fx.env }),
        1,
        [],
        "usage: docks-kit agent-docs pr-template|verify-skill|agent-first <command> [args]\n",
      );
    });
  },
);
