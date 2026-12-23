import { describe, expect, it, vi } from "vitest";

import { runReplayCaseAsync } from "../golden-mutation";
import type { EngineRun } from "../lib/goldenExecution";

function makeReplayHarness(
  overrides: {
    readonly firstExitCode?: number;
    readonly firstOutput?: string;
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
    exitCode: 0,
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
    expect(deps.cleanupProblems).toHaveBeenCalledWith([firstRun]);
  });

  it("rejects missing first-replay output even when the second replay matches its golden", async () => {
    const { firstRun, deps } = makeReplayHarness({
      firstOutput: "",
    });

    await expect(
      runReplayCaseAsync("home-fresh", ["sync"], "/virtual/stubs", deps),
    ).rejects.toThrow("first replay for 'sync' produced no sync completion summary");
    expect(deps.runEngineAsync).toHaveBeenCalledTimes(1);
    expect(deps.cleanupProblems).toHaveBeenCalledWith([firstRun]);
  });

  it("reuses the first replay home for the second run and cleans it up once", async () => {
    const { firstRun, deps } = makeReplayHarness();

    const result = await runReplayCaseAsync("home-fresh", ["sync"], "/virtual/stubs", deps);

    expect(result).toEqual({
      golden: {
        command: ["sync"],
        exitCode: 0,
        argvLog: "argv",
        output: "second replay output",
        tree: {},
      },
      problems: [],
    });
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
    expect(deps.cleanupProblems).toHaveBeenCalledTimes(1);
    expect(deps.cleanupProblems).toHaveBeenCalledWith([firstRun]);
  });
});
