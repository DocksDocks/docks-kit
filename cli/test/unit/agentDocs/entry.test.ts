import { describe, expect, it } from "vitest";

import { sectionTable } from "../../../src/agentDocs/routingTable";
import {
  AGENT_DOCS_HOST_SUPPORTED,
  BASE,
  BASE_FILES,
  STALE,
  VERIFY_SKILL,
  captureInProcess,
  expectRun,
  expectUsage,
  fixture,
  routed,
  runCliHelper,
  withBunMarkdown,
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

  it("invokes product Bun.markdown callbacks instead of hardcoding a heading title", () => {
    const markdown = routed("api");
    const matched = withBunMarkdown(() => sectionTable(markdown, "Context tree"));
    const missed = withBunMarkdown(() => sectionTable(markdown, "Context treeX"));
    expect(matched).toEqual({ header: ["Node", "Scope"], rows: [["\0api\0", "folder"]] });
    expect(missed).toBeNull();
  });

  it("restores stdout.write, stderr.write, cwd, and env identically on success and error", () => {
    const fx = fixture();
    const beforeStdout: unknown = Reflect.get(process.stdout, "write");
    const beforeStderr: unknown = Reflect.get(process.stderr, "write");
    const beforeCwd = process.cwd();
    const beforeEnv = { ...process.env };

    const ok = captureInProcess(
      fx.dir,
      { ...beforeEnv, AGENT_DOCS_CAPTURE_ADDED: "1", PATH: "/custom-only" },
      () => {
        process.stdout.write("out\n");
        process.stderr.write("err\n");
        return 0;
      },
    );
    expect(ok).toEqual({ status: 0, stdout: "out\n", stderr: "err\n" });
    expect(Reflect.get(process.stdout, "write")).toBe(beforeStdout);
    expect(Reflect.get(process.stderr, "write")).toBe(beforeStderr);
    expect(process.cwd()).toBe(beforeCwd);
    expect({ ...process.env }).toEqual(beforeEnv);

    expect(() =>
      captureInProcess(fx.dir, { AGENT_DOCS_CAPTURE_THROW: "1" }, () => {
        process.stdout.write("partial\n");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(Reflect.get(process.stdout, "write")).toBe(beforeStdout);
    expect(Reflect.get(process.stderr, "write")).toBe(beforeStderr);
    expect(process.cwd()).toBe(beforeCwd);
    expect({ ...process.env }).toEqual(beforeEnv);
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
      const routedFx = fixture({
        git: true,
        files: {
          ...BASE_FILES,
          "AGENTS.md": routed("api/AGENTS.md"),
          "api/AGENTS.md": STALE,
        },
      });
      expectRun(runCliHelper("agent-first", ["check"], routedFx), 0, []);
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
