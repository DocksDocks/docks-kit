import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

  it("executes only the requested probe file on all runner operating systems", () => {
    const steps = probe.getIn(["jobs", "probe", "steps"], true);
    if (!isSeq(steps)) throw new Error("Missing probe steps");
    const target = steps.items.find(
      (step) => isMap(step) && step.get("name") === "Run selected tests",
    );
    if (!isMap(target)) throw new Error("Missing probe invocation");
    expect(target.get("shell")).toBe("node {0}");
    const command = target.get("run");
    if (typeof command !== "string") throw new Error("Missing test command");
    const dir = mkdtempSync(join(tmpdir(), "ci-probe-"));
    try {
      symlinkSync(join(workflows, "../../node_modules"), join(dir, "node_modules"), "junction");
      writeFileSync(join(dir, "package.json"), '{"private":true}');
      writeFileSync(
        join(dir, "vitest.config.mjs"),
        'export default {cacheDir:".cache",test:{globals:true}}',
      );
      writeFileSync(
        join(dir, "selected.test.js"),
        'import {writeFileSync} from "node:fs"; test("selected", () => writeFileSync("selected.ran","yes"));',
      );
      writeFileSync(
        join(dir, "unrelated.test.js"),
        'test("must not run", () => { throw Error("wrong selection") });',
      );
      const runProbe = (filter: string) => {
        const run = spawnSync(process.execPath, ["-e", command], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, PROBE_TESTS: filter, PROBE_REPORTER: "default" },
        });
        if (run.error) throw run.error;
        return run;
      };
      const passed = runProbe("selected.test.js");
      expect(passed.status, passed.stdout + passed.stderr).toBe(0);
      expect(readFileSync(join(dir, "selected.ran"), "utf8")).toBe("yes");
      const failed = runProbe("unrelated.test.js");
      expect(failed.status).toBe(1);
      expect(failed.stdout + failed.stderr).toContain("wrong selection");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe("SDK check cache", () => {
  /**
   * Each job that runs `check:sdk`, directly or through `test:ci`, installs the check package from
   * a cache keyed by its own lockfile, so a change to that lockfile alone gets a fresh cache entry.
   */
  it.each([
    ["parity.yml", "portable"],
    ["release-cli.yml", "build"],
  ])(
    "restores a cache keyed by cli/sdk-check/bun.lock before the SDK check in %s %s",
    (file, job) => {
      const steps = load(file).getIn(["jobs", job, "steps"], true);
      if (!isSeq(steps)) throw new Error(`Missing ${job} steps in ${file}`);
      // The text of one field of each step; a missing field gives "".
      const field = (path: ReadonlyArray<string>) =>
        steps.items.map((step) => (isMap(step) ? String(step.getIn(path) ?? "") : ""));
      const uses = field(["uses"]);
      const runs = field(["run"]);
      const keys = field(["with", "key"]);
      const paths = field(["with", "path"]);
      const cacheDirs = field(["env", "BUN_INSTALL_CACHE_DIR"]);
      const restore = uses.findIndex(
        (action, index) =>
          action.startsWith("actions/cache@") &&
          keys[index]?.includes("hashFiles('cli/sdk-check/bun.lock')") === true &&
          keys[index]?.includes("hashFiles('bun.lock')") === false,
      );
      expect(restore, "no cache step keyed by cli/sdk-check/bun.lock").toBeGreaterThanOrEqual(0);
      const check = runs.findIndex((run) => /\bbun run check:sdk\b/.test(run));
      expect(check, "no step runs bun run check:sdk after the cache").toBeGreaterThan(restore);
      expect(cacheDirs[check], "the SDK check must use the restored cache").toBe(paths[restore]);
      const gates = runs.flatMap((run, index) =>
        /\b(?:check:sdk|test:ci)\b/.test(run) ? [index] : [],
      );
      expect(Math.min(...gates), "a gate runs check:sdk before the SDK cache step").toBe(check);
    },
  );
});
