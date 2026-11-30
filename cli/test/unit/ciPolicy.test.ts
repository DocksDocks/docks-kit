import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isMap, isSeq, parseDocument } from "yaml";

const workflows = join(import.meta.dirname, "../../../.github/workflows");
const load = (file: string) => parseDocument(readFileSync(join(workflows, file), "utf8"));
const ci = load("parity.yml");
const jobs = ci.get("jobs", true);
const probe = load("probe.yml");
const gate = ["jobs", "gate"];

function producerIds(): string[] {
  if (!isMap(jobs)) throw new Error("Missing CI jobs");
  return jobs.items.map(({ key }) => String(key)).filter((key) => key !== "gate");
}

function runDecision(command: unknown, env: NodeJS.ProcessEnv): number | null {
  if (typeof command !== "string") throw new Error("Missing workflow decision");
  const run = spawnSync(process.execPath, ["-e", command], { env: { ...process.env, ...env } });
  if (run.error) throw run.error;
  return run.status;
}

describe("on-demand CI", () => {
  it("keeps the release workflow available for tagged and manual releases", () => {
    expect(load("release-cli.yml").hasIn(["on", "workflow_dispatch", "inputs", "tag"])).toBe(true);
  });
  it("never starts routine CI for a push, open, update or timer", () => {
    for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
      const events = load(file).get("on", true);
      if (!isMap(events)) throw new Error(`Unexpected triggers in ${file}`);
      if (file === "release-cli.yml") {
        expect(events.items.map(({ key }) => String(key)).sort()).toEqual([
          "push",
          "workflow_dispatch",
        ]);
        const push = events.get("push", true);
        if (!isMap(push)) throw new Error("Missing release tag trigger");
        expect(push.toJSON()).toEqual({ tags: ["cli-v[0-9]+.[0-9]+.[0-9]+"] });
      } else if (file === "parity.yml") {
        expect(events.toJSON()).toEqual({ pull_request: { types: ["ready_for_review"] } });
      } else {
        expect(events.items.map(({ key }) => String(key))).toEqual(["workflow_dispatch"]);
      }
    }
    expect(ci.get("concurrency")).toBeUndefined();
  });

  it("requires fresh authorization for every candidate job", () => {
    for (const id of producerIds()) {
      expect(ci.getIn(["jobs", id, "if"])).toBe("github.run_attempt == '1'");
      if (id !== "request") expect(ci.getIn(["jobs", id, "needs"])).toBe("request");
    }
    expect(ci.getIn([...gate, "if"])).toBe("always()");
    expect(ci.getIn([...gate, "name"])).toBe("Full CI");
  });

  it("includes every producer in the required result", () => {
    const needs = ci.getIn([...gate, "needs"], true);
    if (!isSeq(needs)) throw new Error("The full gate has no dependencies");
    expect(needs.items.map(String).sort()).toEqual(producerIds().sort());
  });

  it("rejects partial results and later attempts, even with a reused success", () => {
    const path = [...gate, "steps", 0];
    const command = ci.getIn([...path, "run"]);
    expect(ci.getIn([...path, "shell"])).toBe("node {0}");
    expect(ci.getIn([...path, "env", "RESULTS"])).toBe("${{ toJSON(needs) }}");
    const results = Object.fromEntries(producerIds().map((id) => [id, { result: "success" }]));
    const decide = (needs: Readonly<Record<string, { readonly result?: string }>>, attempt = "1") =>
      runDecision(command, { RESULTS: JSON.stringify(needs), GITHUB_RUN_ATTEMPT: attempt });
    expect(decide(results)).toBe(0);
    expect(decide(results, "2")).toBe(1);
    const { portable: _portable, ...incomplete } = results;
    expect(decide(incomplete)).toBe(1);
    for (const result of ["failure", "skipped", "cancelled"]) {
      expect(decide({ ...results, portable: { result } })).toBe(1);
    }
    expect(decide({ ...results, portable: {} })).toBe(1);
  });

  it("rejects empty and option-like probe filters before installing dependencies", () => {
    const validation = ["jobs", "probe", "steps", 0];
    expect(probe.getIn([...validation, "shell"])).toBe("node {0}");
    const command = probe.getIn([...validation, "run"]);
    for (const filter of ["", "  ", "--help", " --help", "-t"]) {
      expect(runDecision(command, { PROBE_TESTS: filter })).toBe(2);
    }
    expect(runDecision(command, { PROBE_TESTS: "cli/test/unit/dependencyPins.test.ts" })).toBe(0);
  });
});
