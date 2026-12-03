import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  existsSync,
  mkdirSync,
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
import { tempDir } from "../lib/extensions/harness";

/** The checkout root: the dependencies and the manifest come from here, whatever `CI_WORKFLOWS` names. */
const checkout = join(import.meta.dirname, "../../..");
/** `CI_WORKFLOWS` points the test at another copy of the workflows, so a mutated copy can prove the cases red. */
const workflows = process.env["CI_WORKFLOWS"] ?? join(checkout, ".github/workflows");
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

/**
 * Run `use` in a sandbox with a `selected` test file and an `unrelated` one
 * that fails; `runProbe` runs the "Run selected tests" step of `probe.yml`
 * there, with `RUNNER_TEMP` set to a separate folder, as on a runner.
 */
function inProbeSandbox(
  use: (
    runProbe: (filter: string, reporter: string) => SpawnSyncReturns<string>,
    folders: { readonly checkout: string; readonly runnerTemp: string },
  ) => void,
): void {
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
  const runnerTemp = mkdtempSync(join(tmpdir(), "ci-probe-runner-temp-"));
  try {
    symlinkSync(join(checkout, "node_modules"), join(dir, "node_modules"), "junction");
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
    // A file that fails to load, and a file whose worker dies before it records a result.
    writeFileSync(
      join(dir, "broken.test.js"),
      'throw Error("load failure"); test("never", () => {});',
    );
    writeFileSync(
      join(dir, "crash.test.js"),
      'test("crash", () => process.kill(process.pid, "SIGKILL"));',
    );
    // A worker that dies after Vitest has recorded a failed test of the same file.
    writeFileSync(
      join(dir, "mixed.test.js"),
      'test("fails", () => { throw Error("x") }); test("waits", () => new Promise((done) => setTimeout(done, 200))); test("dies", () => process.kill(process.pid, "SIGKILL"));',
    );
    use(
      (filter, reporter) => {
        const run = spawnSync(process.execPath, ["-e", command], {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            PROBE_TESTS: filter,
            PROBE_REPORTER: reporter,
            RUNNER_TEMP: runnerTemp,
          },
        });
        if (run.error) throw run.error;
        return run;
      },
      { checkout: dir, runnerTemp },
    );
    expect(readFileSync(join(dir, "selected.ran"), "utf8")).toBe("yes");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    rmSync(runnerTemp, { recursive: true, force: true, maxRetries: 3 });
  }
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

  it("runs every job on every attempt with no attempt condition", () => {
    for (const id of producerIds()) {
      expect(ci.getIn(["jobs", id, "if"]), id).toBeUndefined();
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

  it("passes any attempt only when every required job passed", () => {
    const path = [...gate, "steps", 0];
    const command = ci.getIn([...path, "run"]);
    expect(ci.getIn([...path, "shell"])).toBe("node {0}");
    expect(ci.getIn([...path, "env", "RESULTS"])).toBe("${{ toJSON(needs) }}");
    const results = Object.fromEntries(producerIds().map((id) => [id, { result: "success" }]));
    const decide = (needs: Readonly<Record<string, { readonly result?: string }>>, attempt = "2") =>
      runDecision(command, { RESULTS: JSON.stringify(needs), GITHUB_RUN_ATTEMPT: attempt });
    for (const attempt of ["1", "2", "3"]) expect(decide(results, attempt)).toBe(0);
    for (const result of ["skipped", "failure"]) {
      expect(decide({ ...results, request: { result } })).toBe(1);
    }
    for (const id of producerIds()) {
      const { [id]: _omitted, ...incomplete } = results;
      expect(decide(incomplete), `without ${id}`).toBe(1);
    }
    for (const result of ["failure", "skipped", "cancelled"]) {
      expect(decide({ ...results, portable: { result } })).toBe(1);
    }
    expect(decide({ ...results, portable: {} })).toBe(1);
    expect(decide({ ...results, extra: { result: "failure" } })).toBe(1);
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
    inProbeSandbox((runProbe) => {
      const passed = runProbe("selected.test.js", "default");
      expect(passed.status, passed.stdout + passed.stderr).toBe(0);
      const failed = runProbe("unrelated.test.js", "default");
      expect(failed.status).toBe(1);
      expect(failed.stdout + failed.stderr).toContain("wrong selection");
    });
  });

  it("prints one result record when a probe asks for the json reporter", () => {
    // The record goes to the log: the probe uploads no artifact.
    expect(JSON.stringify(probe.toJSON())).not.toContain("actions/upload-artifact");
    inProbeSandbox((runProbe, { checkout: sandbox, runnerTemp }) => {
      /** The exit status and the one `PROBE-RESULTS` record of a json probe run of `filter`. */
      const probeRecord = (filter: string) => {
        const run = runProbe(filter, "json");
        const records = run.stdout.split("\n").filter((line) => line.startsWith("PROBE-RESULTS {"));
        expect(records, `one result record for ${filter}`).toHaveLength(1);
        return {
          status: run.status,
          record: JSON.parse(records[0]!.slice("PROBE-RESULTS ".length)),
        };
      };
      expect(probeRecord("selected.test.js")).toEqual({
        status: 0,
        record: { fileErrors: 0, tests: [{ title: "selected", status: "passed" }] },
      });
      // The report stays out of the checkout, whose tree-clean guard counts every new file.
      expect(existsSync(join(sandbox, "probe-report.json")), "report in the checkout").toBe(false);
      expect(existsSync(join(runnerTemp, "probe-report.json")), "report in RUNNER_TEMP").toBe(true);
      // A file that fails to load and a file whose worker died each count as a file error.
      expect(probeRecord("broken.test.js"), "load failure").toEqual({
        status: 1,
        record: { fileErrors: 1, tests: [] },
      });
      expect(probeRecord("crash.test.js"), "worker crash").toEqual({
        status: 1,
        record: { fileErrors: 1, tests: [{ title: "crash", status: "pending" }] },
      });
      const mixed = probeRecord("mixed.test.js");
      expect(mixed.status).toBe(1);
      expect(mixed.record.fileErrors, "worker crash after a failure").toBe(1);
    });
  });
});

describe("SDK check cache", () => {
  /**
   * The file arguments of each `hashFiles(...)` call inside a `${{ }}` expression of a cache key,
   * without spaces or quotes. Text outside an expression is literal key text and hashes nothing.
   */
  const hashedFiles = (key: string): string[] =>
    [...key.matchAll(/\$\{\{(.*?)\}\}/g)].flatMap(([, expression = ""]) =>
      [...expression.matchAll(/hashFiles\(([^)]*)\)/g)].flatMap(([, args = ""]) =>
        args.split(",").map((arg) => arg.trim().replace(/^(['"])(.*)\1$/, "$2")),
      ),
    );

  /**
   * The scripts that the `bun run` commands of a package script run: every name after `--parallel`
   * or `--sequential`, else the first name only (the later words are its arguments).
   */
  const bunRunScripts = (script: string): string[] =>
    script.split(/&&|\|\|?|;/).flatMap((command) => {
      const [bun, run, ...words] = command.trim().split(/\s+/);
      if (bun !== "bun" || run !== "run") return [];
      const names = words.filter((word) => !word.startsWith("-"));
      return words.some((word) => word === "--parallel" || word === "--sequential")
        ? names
        : names.slice(0, 1);
    });

  /**
   * The steps of `job` in `file`, as the text of one field of each step (a missing field gives ""),
   * and the index of the cache step keyed by `cli/sdk-check/bun.lock` alone (-1 when none is): a key
   * that also hashes the root lockfile, or any other file, does not count.
   */
  function stepFields(file: string, job: string) {
    const steps = load(file).getIn(["jobs", job, "steps"], true);
    if (!isSeq(steps)) throw new Error(`Missing ${job} steps in ${file}`);
    const field = (path: ReadonlyArray<string>) =>
      steps.items.map((step) => (isMap(step) ? String(step.getIn(path) ?? "") : ""));
    const uses = field(["uses"]);
    const keys = field(["with", "key"]);
    const sdkCache = uses.findIndex(
      (action, index) =>
        action.startsWith("actions/cache@") &&
        JSON.stringify(hashedFiles(keys[index] ?? "")) ===
          JSON.stringify(["cli/sdk-check/bun.lock"]),
    );
    return {
      runs: field(["run"]),
      paths: field(["with", "path"]),
      cacheDirs: field(["env", "BUN_INSTALL_CACHE_DIR"]),
      conditions: field(["if"]),
      sdkCache,
    };
  }

  /**
   * Each job that runs `check:sdk`, directly or through `test:ci`, installs the check package from
   * a cache keyed by its own lockfile, so a change to that lockfile alone gets a fresh cache entry.
   * The parity Linux job runs `check:sdk` with that cache. The release job only installs the check
   * package with it, and its `test:ci` then runs the SDK check.
   */
  it.each([
    ["parity.yml", "portable", /^bun run check:sdk$/m],
    ["release-cli.yml", "build", /^bun install --frozen-lockfile --cwd cli\/sdk-check$/m],
  ])(
    "restores a cache keyed by cli/sdk-check/bun.lock before the SDK install in %s %s",
    (file, job, consumer) => {
      const { runs, paths, cacheDirs, sdkCache: restore } = stepFields(file, job);
      expect(restore, "no cache step keyed by cli/sdk-check/bun.lock").toBeGreaterThanOrEqual(0);
      const install = runs.findIndex((run) => consumer.test(run));
      expect(install, "no step installs the check package after the cache").toBeGreaterThan(
        restore,
      );
      expect(cacheDirs[install], "the SDK install must use the restored cache").toBe(
        paths[restore],
      );
      const gates = runs.flatMap((run, index) =>
        /\b(?:check:sdk|test:ci)\b/.test(run) ? [index] : [],
      );
      expect(gates.length, "no step runs the SDK check").toBeGreaterThan(0);
      expect(Math.min(...gates), "a gate runs before the SDK install").toBeGreaterThanOrEqual(
        install,
      );
    },
  );

  /**
   * The release install step runs as GitHub runs a `run` block (`bash -e`), in a folder with a
   * stand-in `bun` that records its arguments. Without the lockfile, a frozen install would resolve
   * a fresh dependency set, so the step must stop before it starts Bun.
   */
  it.skipIf(process.platform === "win32")(
    "refuses to start Bun in the release job without cli/sdk-check/bun.lock",
    () => {
      const { runs } = stepFields("release-cli.yml", "build");
      const install = runs.find((run) =>
        /^bun install --frozen-lockfile --cwd cli\/sdk-check$/m.test(run),
      );
      if (install === undefined) throw new Error("Missing the SDK check install step");
      const dir = tempDir("ci-sdk-install-");
      const bin = join(dir, "bin");
      mkdirSync(join(dir, "cli", "sdk-check"), { recursive: true });
      mkdirSync(bin);
      writeFileSync(join(bin, "bun"), '#!/bin/sh\necho "$@" > "$BUN_CALLS"\n', { mode: 0o755 });
      const calls = join(dir, "bun-calls");
      const step = () =>
        spawnSync("bash", ["-e", "-c", install], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, BUN_CALLS: calls },
        });
      const refused = step();
      expect(refused.status).toBe(1);
      expect(refused.stdout).toContain("::error::cli/sdk-check/bun.lock is missing");
      expect(existsSync(calls), "the step started Bun without the lockfile").toBe(false);

      writeFileSync(join(dir, "cli", "sdk-check", "bun.lock"), "{}\n");
      const installed = step();
      expect(installed.status, installed.stderr).toBe(0);
      expect(readFileSync(calls, "utf8")).toBe("install --frozen-lockfile --cwd cli/sdk-check\n");
    },
  );

  it("runs check:sdk once in the Full CI Linux job, in its own step after the cache", () => {
    const { runs, cacheDirs, conditions, sdkCache: restore } = stepFields("parity.yml", "portable");
    // The job runs on a matrix; the SDK steps run on its Linux runner.
    const runners = ci.getIn(["jobs", "portable", "strategy", "matrix", "os"], true);
    if (!isSeq(runners)) throw new Error("Missing the portable job matrix");
    expect(runners.items.map(String).some((os) => os.startsWith("ubuntu-"))).toBe(true);
    expect(restore, "no cache step keyed by cli/sdk-check/bun.lock").toBeGreaterThanOrEqual(0);
    expect(conditions[restore], "the SDK cache step must run on Linux").toBe(
      "runner.os == 'Linux'",
    );
    const checks = runs.flatMap((run, index) => (/\bcheck:sdk\b/.test(run) ? [index] : []));
    expect(checks, "check:sdk must run in one step of the Linux job").toHaveLength(1);
    const step = checks[0] ?? -1;
    expect(runs[step]?.trim(), "check:sdk must not share the parallel list").toBe(
      "bun run check:sdk",
    );
    expect(cacheDirs[step]).toBe("${{ runner.temp }}/bun-sdk-check-cache");
    expect(conditions[step], "the SDK check must run on Linux").toBe("runner.os == 'Linux'");
    expect(step, "the SDK check must run after the cache step").toBeGreaterThan(restore);
  });

  it("runs the SDK check of the release job once, inside test:ci", () => {
    const { runs, conditions, sdkCache: restore } = stepFields("release-cli.yml", "build");
    const install = runs.findIndex((run) =>
      /^bun install --frozen-lockfile --cwd cli\/sdk-check$/m.test(run),
    );
    // Only a step whose whole command is `bun run test:ci` runs the gate; a step that names it does not.
    const gates = runs.flatMap((run, index) => (run.trim() === "bun run test:ci" ? [index] : []));
    expect(gates, "test:ci must run in one release step").toHaveLength(1);
    expect(
      runs.flatMap((run, index) => (/\btest:ci\b/.test(run) ? [index] : [])),
      "a release step other than the gate runs test:ci",
    ).toEqual(gates);
    expect(
      [conditions[restore], conditions[install], conditions[gates[0] ?? -1]],
      "the SDK steps and the test:ci step must not be skipped",
    ).toEqual(["", "", ""]);
    expect(
      runs.filter((run) => /\bcheck:sdk\b/.test(run)),
      "a release step runs check:sdk outside test:ci",
    ).toEqual([]);
    const manifest: unknown = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
    const scripts = Object(Object(manifest).scripts);
    expect(bunRunScripts(String(scripts["test:ci"])), "test:ci must run check:sdk").toContain(
      "check:sdk",
    );
    expect(String(scripts["check:sdk"]), "check:sdk must run the SDK check script").toMatch(
      /^bun cli\/scripts\/sdk-check\.ts(?:\s|$)/,
    );
  });
});
