import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isMap, isSeq, parseDocument } from "yaml";

const workflows = join(import.meta.dirname, "../../../.github/workflows");
const load = (file: string) => parseDocument(readFileSync(join(workflows, file), "utf8"));
const ci = load("parity.yml");
const jobs = ci.get("jobs", true);
const label = "github.event.label.name == 'run-ci'";
const gate = ["jobs", "gate"];

function producerIds(): string[] {
  if (!isMap(jobs)) throw new Error("Missing CI jobs");
  return jobs.items.map(({ key }) => String(key)).filter((key) => key !== "gate");
}

describe("on-demand CI", () => {
  it("never starts routine CI for a push, open, update or timer", () => {
    for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
      const events = load(file).get("on", true);
      if (!isMap(events)) throw new Error(`Unexpected triggers in ${file}`);
      if (file === "release-cli.yml") {
        expect(events.getIn(["push", "tags"])).toBeDefined();
        expect(events.getIn(["push", "branches"])).toBeUndefined();
      } else if (file === "parity.yml") {
        expect(events.toJSON()).toEqual({ pull_request: { types: ["labeled"] } });
      } else {
        expect(events.items.map(({ key }) => String(key))).toEqual(["workflow_dispatch"]);
      }
    }
    expect(ci.get("concurrency")).toBeUndefined();
  });

  it("requires an explicit request, not a label already on the PR", () => {
    expect(ci.getIn(["jobs", "request", "if"])).toBe(label);
    for (const id of producerIds()) {
      if (id !== "request") expect(ci.getIn(["jobs", id, "needs"])).toBe("request");
    }
    expect(ci.getIn([...gate, "if"])).toBe(`always() && ${label}`);
    expect(ci.getIn([...gate, "name"])).toBe(
      "${{ " + label + " && 'Full CI' || 'Ignored label' }}",
    );
  });

  it("includes every producer in the required result", () => {
    const needs = ci.getIn([...gate, "needs"], true);
    if (!isSeq(needs)) throw new Error("The full gate has no dependencies");
    expect(needs.items.map(String).sort()).toEqual(producerIds().sort());
  });

  it("rejects a failed, skipped, cancelled or missing result", () => {
    const path = [...gate, "steps", 0];
    const command = ci.getIn([...path, "run"]);
    expect(ci.getIn([...path, "shell"])).toBe("node {0}");
    expect(ci.getIn([...path, "env", "RESULTS"])).toBe("${{ toJSON(needs) }}");
    if (typeof command !== "string") throw new Error("Missing full gate decision");
    for (const result of ["success", "failure", "skipped", "cancelled", undefined]) {
      const RESULTS = JSON.stringify({ first: { result: "success" }, last: { result } });
      const { status, error } = spawnSync(process.execPath, ["-e", command], {
        env: { ...process.env, RESULTS },
      });
      if (error) throw error;
      expect(status, String(result)).toBe(result === "success" ? 0 : 1);
    }
  });
});
