import { describe, expect, it, vi } from "vitest";

import { collectCases, runReplayCaseAsync } from "../golden-mutation";
import type { EngineRun } from "../lib/goldenExecution";
import { REPLAYS } from "../lib/goldenMutationCatalog";

function makeReplayHarness(
  overrides: {
    readonly firstExitCode?: number;
    readonly firstOutput?: string;
    readonly secondExitCode?: number;
    readonly secondOutput?: string;
  } = {},
) {
  const firstRun: EngineRun = {
    exitCode: overrides.firstExitCode ?? 0,
    output: overrides.firstOutput ?? "--- Sync complete ---\n",
    stdout: overrides.firstOutput ?? "--- Sync complete ---\n",
    home: "/virtual/replay-home",
    argvLog: "",
  };
  const secondRun: EngineRun = {
    exitCode: overrides.secondExitCode ?? 0,
    output: overrides.secondOutput ?? "second replay output",
    stdout: overrides.secondOutput ?? "second replay output",
    home: firstRun.home,
    argvLog: "",
  };
  const runEngineAsync = vi.fn(async () =>
    runEngineAsync.mock.calls.length === 1 ? firstRun : secondRun,
  );
  const readArgvLog = vi.fn(() => "argv");
  const cleanupProblems = vi.fn(() => []);
  const snapshotTreeResult = vi.fn(() => ({ kind: "snapshot" as const, tree: {} }));
  return {
    firstRun,
    secondRun,
    deps: {
      runEngineAsync,
      readArgvLog,
      cleanupProblems,
      snapshotTreeResult,
    },
  };
}

describe("golden mutation replay anchors", () => {
  it("rejects a failed first replay even when the second replay matches its golden", async () => {
    const { firstRun, deps } = makeReplayHarness({
      firstExitCode: 7,
      firstOutput: "first replay failed\n",
    });

    await expect(
      runReplayCaseAsync("home-fresh", ["sync"], "/virtual/stubs", deps),
    ).rejects.toThrow("first replay failed for 'sync' with exit code 7");
    expect(deps.runEngineAsync).toHaveBeenCalledTimes(1);
    expect(deps.cleanupProblems).toHaveBeenCalledTimes(1);
    expect(deps.cleanupProblems).toHaveBeenCalledWith([firstRun]);
  });

  it.each([
    ["empty", ""],
    ["non-matching nonempty", "sync finished without expected banner\n"],
  ] as const)(
    "rejects %s first-replay output even when the second replay matches its golden",
    async (_kind, firstOutput) => {
      const { firstRun, deps } = makeReplayHarness({
        firstOutput,
      });

      await expect(
        runReplayCaseAsync("home-fresh", ["sync"], "/virtual/stubs", deps),
      ).rejects.toThrow("first replay for 'sync' produced no sync completion summary");
      expect(deps.runEngineAsync).toHaveBeenCalledTimes(1);
      expect(deps.cleanupProblems).toHaveBeenCalledTimes(1);
      expect(deps.cleanupProblems).toHaveBeenCalledWith([firstRun]);
    },
  );

  it("reuses the first replay home for the second run, records the second exit code, and cleans up once", async () => {
    const { firstRun, secondRun, deps } = makeReplayHarness({
      secondExitCode: 3,
      secondOutput: "second replay output",
    });

    const result = await runReplayCaseAsync("home-fresh", ["sync"], "/virtual/stubs", deps);

    expect(result).toEqual({
      golden: {
        command: ["sync"],
        exitCode: 3,
        argvLog: "argv",
        output: "second replay output",
        tree: {},
      },
      problems: [],
    });
    expect(deps.runEngineAsync).toHaveBeenCalledTimes(2);
    expect(deps.runEngineAsync).toHaveBeenNthCalledWith(
      1,
      ["sync"],
      "home-fresh",
      "/virtual/stubs",
    );
    expect(deps.runEngineAsync).toHaveBeenNthCalledWith(
      2,
      ["sync"],
      "home-fresh",
      "/virtual/stubs",
      { reuseHome: firstRun.home },
    );
    expect(deps.readArgvLog).toHaveBeenCalledTimes(1);
    expect(deps.readArgvLog).toHaveBeenCalledWith(secondRun);
    expect(deps.snapshotTreeResult).toHaveBeenCalledTimes(1);
    expect(deps.snapshotTreeResult).toHaveBeenCalledWith(secondRun.home);
    expect(deps.cleanupProblems).toHaveBeenCalledTimes(1);
    expect(deps.cleanupProblems).toHaveBeenCalledWith([firstRun]);
  });

  it("schedules and runs every REPLAYS row through collectCases", async () => {
    expect(REPLAYS).toHaveLength(3);
    const executedReplays: Array<{
      readonly fixture: string;
      readonly cmd: ReadonlyArray<string>;
      readonly stubDir: string;
    }> = [];
    const harnesses = new Map<string, ReturnType<typeof makeReplayHarness>>();
    const makeStubDir = vi.fn(() => {
      throw new Error("unexpected makeStubDir call");
    });
    const runCaseAsync = vi.fn(async () => {
      throw new Error("unexpected runCaseAsync call");
    });
    const channelInvariantProblemsAsync = vi.fn(async () => {
      throw new Error("unexpected channelInvariantProblemsAsync call");
    });

    const result = await collectCases(
      { proveRed: false, updateGoldens: false, filter: /replay=2nd/ },
      "/virtual/stubs",
      {
        makeStubDir,
        runCaseAsync,
        channelInvariantProblemsAsync,
        runReplayCaseAsync: async (fixture, cmd, stubDir) => {
          const label = `fixture=${fixture} cmd=${cmd.join(" ")} replay=2nd`;
          executedReplays.push({ fixture, cmd, stubDir });
          const harness = makeReplayHarness({
            secondExitCode: 0,
            secondOutput: `replay:${fixture}:${cmd.join(" ")}`,
          });
          harnesses.set(label, harness);
          return runReplayCaseAsync(fixture, cmd, stubDir, harness.deps);
        },
      },
    );

    const expectedLabels = REPLAYS.map(
      ({ fixture, cmd }) => `fixture=${fixture} cmd=${cmd.join(" ")} replay=2nd`,
    );
    expect(result.selectedChecks).toBe(REPLAYS.length);
    expect(result.invariantFailures).toBe(0);
    expect(Object.keys(result.cases)).toEqual(expectedLabels);
    expect(executedReplays).toEqual(
      REPLAYS.map(({ fixture, cmd }) => ({
        fixture,
        cmd,
        stubDir: "/virtual/stubs",
      })),
    );
    for (const { fixture, cmd } of REPLAYS) {
      const label = `fixture=${fixture} cmd=${cmd.join(" ")} replay=2nd`;
      expect(result.cases[label]).toEqual({
        command: cmd,
        exitCode: 0,
        argvLog: "argv",
        output: `replay:${fixture}:${cmd.join(" ")}`,
        tree: {},
      });
      const harness = harnesses.get(label);
      expect(harness?.deps.runEngineAsync).toHaveBeenCalledTimes(2);
      expect(harness?.deps.cleanupProblems).toHaveBeenCalledTimes(1);
    }
    expect(makeStubDir).not.toHaveBeenCalled();
    expect(runCaseAsync).not.toHaveBeenCalled();
    expect(channelInvariantProblemsAsync).not.toHaveBeenCalled();
  });
});
