import { createHash, randomBytes } from "node:crypto";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  type YAMLSeq,
} from "yaml";
import { tempDir } from "../lib/extensions/harness";
import { gitEnv, git as runGit } from "../lib/gitFixture";
import { readGolden } from "../lib/goldenProveRed";
import { removeTree } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import { verifiedVersion } from "../lib/toolchainManifest";

/** The checkout root: the dependencies and the manifest come from here, whatever `CI_WORKFLOWS` names. */
const checkout = join(import.meta.dirname, "../../..");
/** `CI_WORKFLOWS` points the test at another copy of the workflows, so a mutated copy can prove the cases red. */
const workflows = process.env["CI_WORKFLOWS"] ?? join(checkout, ".github/workflows");
const load = (file: string) => parseDocument(readFileSync(join(workflows, file), "utf8"));
const ci = load("parity.yml");
const jobs = ci.get("jobs", true);
const probe = load("probe.yml");
const gate = ["jobs", "gate"];
const fullCiStep = [...gate, "steps", 0];
const gateCommand = ci.getIn([...fullCiStep, "run"]);
const SETUP_ACTION = "./.github/actions/setup-bun-cache";
const CI_SETUP_ACTION = "./.github/actions/setup-bun-ci";
const OTHER_PRODUCERS = [
  "request",
  "lint",
  "portable",
  "portable-windows-checks",
  "native-linux-arm64",
  "golden-dryrun",
  "golden-mutation",
];
const UNIT_SHARDS = [
  { os: "linux", runner: "ubuntu-24.04", count: 5, timeout: 11 },
  { os: "windows", runner: "windows-2025", count: 2, timeout: 5 },
].flatMap(({ os, runner, count, timeout }) =>
  Array.from({ length: count }, (_, index) => ({
    id: `portable-${os}-unit-${String(index + 1)}`,
    fraction: `${String(index + 1)}/${String(count)}`,
    first: index === 0,
    os,
    runner,
    timeout,
  })),
);
const SHARD_IDS = UNIT_SHARDS.map(({ id }) => id);
const DEDICATED_PROJECT_JOBS = [
  {
    id: "portable-linux-backstop",
    name: "portable (ubuntu-24.04) backstop",
    runner: "ubuntu-24.04",
    timeout: 10,
    fullHistory: false,
    project: "backstop",
  },
  {
    id: "portable-linux-review-benchmark",
    name: "portable (ubuntu-24.04) review-benchmark",
    runner: "ubuntu-24.04",
    timeout: 25,
    fullHistory: true,
    project: "review-benchmark",
  },
  {
    id: "portable-windows-backstop",
    name: "portable (windows-2025) backstop",
    runner: "windows-2025",
    timeout: 10,
    fullHistory: false,
    project: "backstop",
  },
] as const;
const DEDICATED_PROJECT_IDS = DEDICATED_PROJECT_JOBS.map(({ id }) => id);
const REQUIRED_PRODUCERS = [...OTHER_PRODUCERS, ...SHARD_IDS, ...DEDICATED_PROJECT_IDS].sort();
const successes = (ids: ReadonlyArray<string>) =>
  Object.fromEntries(ids.map((id) => [id, { result: "success" }]));
const complete = successes(REQUIRED_PRODUCERS);
const RUNS_BUN = /\bbun\b(?![-./])/;
const workflowFiles = readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name));

function yamlField(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (isScalar(node) && (node.value === null || node.value === undefined)) return undefined;
  return node.toString();
}

const stepField = (step: unknown, path: ReadonlyArray<string>): string =>
  isMap(step) ? (yamlField(step.getIn(path, true)) ?? "") : "";

function runBashStep(
  script: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
  const step = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, BASH_ENV: undefined, ENV: undefined, ...env },
  });
  if (step.error) throw step.error;
  return step;
}

function producerIds(): string[] {
  if (!isMap(jobs)) throw new Error("Missing CI jobs");
  return jobs.items.map(({ key }) => String(key)).filter((key) => key !== "gate");
}

const DECISION_BATCH_HARNESS = [
  'const fs = require("node:fs");',
  'const { availableParallelism } = require("node:os");',
  'const { Worker } = require("node:worker_threads");',
  'const { command, cases, marker } = JSON.parse(fs.readFileSync(0, "utf8"));',
  "const baseEnv = { ...process.env };",
  'const toStatus = (code) => (process.platform === "win32" ? code >>> 0 : code & 0xff);',
  "const envFor = (overrides) => {",
  "  const env = { ...baseEnv };",
  "  for (const [key, value] of overrides) {",
  "    if (value === null) delete env[key];",
  "    else env[key] = value;",
  "  }",
  "  return env;",
  "};",
  "const runCase = (overrides) =>",
  "  new Promise((resolve) => {",
  "    const worker = new Worker(command, {",
  "      eval: true,",
  "      env: envFor(overrides),",
  "      execArgv: [],",
  "      stdout: true,",
  "      stderr: true,",
  "    });",
  "    worker.stdout.resume();",
  "    worker.stderr.resume();",
  '    worker.on("error", () => {});',
  '    worker.on("exit", (code) => resolve(toStatus(code)));',
  "  });",
  "(async () => {",
  "  const statuses = new Array(cases.length);",
  "  const concurrency = Math.max(1, Math.min(8, availableParallelism(), cases.length));",
  "  let next = 0;",
  "  await Promise.all(",
  "    Array.from({ length: concurrency }, async () => {",
  "      while (next < cases.length) {",
  "        const index = next++;",
  "        statuses[index] = await runCase(cases[index]);",
  "      }",
  "    }),",
  "  );",
  "  process.stdout.write(`\\n${marker}${JSON.stringify(statuses)}\\n`);",
  "})().catch((error) => {",
  "  process.stderr.write(",
  "    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\\n`,",
  "  );",
  "  process.exit(1);",
  "});",
].join("\n");

function runDecisions(
  command: unknown,
  cases: ReadonlyArray<NodeJS.ProcessEnv>,
): ReadonlyArray<number> {
  if (typeof command !== "string") throw new Error("Missing workflow decision");
  if (cases.length === 0) return [];
  const marker = `DECISION_BATCH_${randomBytes(16).toString("hex")}:`;
  const serializedCases = cases.map((env) =>
    Object.entries(env).map(([key, value]): readonly [string, string | null] => [
      key,
      value === undefined ? null : value,
    ]),
  );
  const run = spawnSync(process.execPath, ["-e", DECISION_BATCH_HARNESS], {
    input: JSON.stringify({ command, cases: serializedCases, marker }),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
  });
  if (run.error !== undefined) throw run.error;
  if (run.signal !== null) {
    throw new Error(
      `Batched workflow decision terminated by signal ${run.signal}: ${run.stdout}${run.stderr}`,
    );
  }
  if (run.status !== 0) {
    throw new Error(
      `Batched workflow decision exited ${String(run.status)}: ${run.stdout}${run.stderr}`,
    );
  }
  const line = run.stdout
    .split(/\r?\n/)
    .filter((entry) => entry.startsWith(marker))
    .at(-1);
  if (line === undefined) {
    throw new Error(`Missing batched workflow decision marker: ${run.stdout}${run.stderr}`);
  }
  const statuses: unknown = JSON.parse(line.slice(marker.length));
  if (
    !Array.isArray(statuses) ||
    statuses.length !== cases.length ||
    !statuses.every((status): status is number => typeof status === "number")
  ) {
    throw new Error(`Invalid batched workflow decision output: ${line.slice(marker.length)}`);
  }
  return statuses;
}

function runDecision(command: unknown, env: NodeJS.ProcessEnv): number | null {
  if (typeof command !== "string") throw new Error("Missing workflow decision");
  const run = spawnSync(process.execPath, ["-e", command], { env: { ...process.env, ...env } });
  if (run.error) throw run.error;
  return run.status;
}

function decide(needs: Readonly<Record<string, { readonly result?: string }>>, attempt: string) {
  return runDecision(gateCommand, { RESULTS: JSON.stringify(needs), GITHUB_RUN_ATTEMPT: attempt });
}

function decideBatch(
  cases: ReadonlyArray<{
    readonly needs: Readonly<Record<string, { readonly result?: string }>>;
    readonly attempt: string;
  }>,
): ReadonlyArray<number> {
  return runDecisions(
    gateCommand,
    cases.map(({ needs, attempt }) => ({
      RESULTS: JSON.stringify(needs),
      GITHUB_RUN_ATTEMPT: attempt,
    })),
  );
}

/** A reporter that the probe's `--reporter` flags cannot drop: it marks each recorded test result. */
const REPORTED =
  'import {writeFileSync} from "node:fs"; const plugins = [{name:"reported",configureVitest({vitest}){vitest.config.reporters.push({onTestCaseResult(test){writeFileSync(`${test.id}.reported`,"")}})}}];';

/** The Vitest configuration of the probe sandbox: one project that runs the `*.test.js` files. */
const SANDBOX_CONFIG = `${REPORTED} export default {cacheDir:".cache",plugins,test:{globals:true}}`;

const PROBE_TIMEOUT_MS = SPAWN_TIMEOUT_MS / 2;

const KILL_AFTER_REPORT = `new Promise((done) => { const poll = () => existsSync(\`\${id}.reported\`) ? done() : setTimeout(poll, 10); poll(); }).then(() => process.kill(process.pid, "SIGKILL"))`;

/**
 * A sandbox configuration with two projects that both run `twin.check.js`; only the worker of
 * `twin-b` dies after the result of its file, so the json report holds two rows with one path and
 * different completion. Both projects set `PROBE_TWIN_CRASH`, so no inherited value changes it.
 */
const TWIN_CONFIG = `${REPORTED} export default {cacheDir:".cache",plugins,test:{projects:[{test:{name:"twin-a",globals:true,include:["twin.check.js"],env:{PROBE_TWIN_CRASH:"0"}}},{test:{name:"twin-b",globals:true,include:["twin.check.js"],env:{PROBE_TWIN_CRASH:"1"}}}]}}`;

/**
 * Run `use` in a sandbox with a `selected` test file and an `unrelated` one
 * that fails, under the Vitest configuration `config`; `runProbe` runs the
 * "Run selected tests" step of `probe.yml` there, with `RUNNER_TEMP` set to a
 * separate folder, as on a runner.
 */
function inProbeSandbox(
  use: (
    runProbe: (filter: string, reporter: string) => SpawnSyncReturns<string>,
    folders: { readonly checkout: string; readonly runnerTemp: string },
  ) => void,
  config = SANDBOX_CONFIG,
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
  let cleanupError: Error | undefined;
  try {
    symlinkSync(join(checkout, "node_modules"), join(dir, "node_modules"), "junction");
    writeFileSync(join(dir, "package.json"), '{"private":true}');
    writeFileSync(join(dir, "vitest.config.mjs"), config);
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
      join(dir, "killed.test.js"),
      'test("crash", () => process.kill(process.pid, "SIGKILL"));',
    );
    // A worker that dies after Vitest has recorded a failed test of the same file.
    writeFileSync(
      join(dir, "mixed.test.js"),
      'test("fails", () => { throw Error("x") }); test("waits", () => new Promise((done) => setTimeout(done, 200))); test("dies", () => process.kill(process.pid, "SIGKILL"));',
    );
    // A worker that dies in `afterAll`, after Vitest recorded each result of its file: a failed test.
    // The hook timeout is only a hang guard for a missing marker.
    writeFileSync(
      join(dir, "failcrash.test.js"),
      `import {existsSync} from "node:fs"; let id; test("fails", ({task}) => { id = task.id; throw Error("x") }); afterAll(() => ${KILL_AFTER_REPORT}, ${PROBE_TIMEOUT_MS / 2});`,
    );
    writeFileSync(
      join(dir, "twin.check.js"),
      `import {existsSync} from "node:fs"; let id; test("fails", ({task}) => { id = task.id; throw Error("x") }); afterAll(() => process.env.PROBE_TWIN_CRASH === "1" ? ${KILL_AFTER_REPORT} : undefined, ${PROBE_TIMEOUT_MS / 2});`,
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
          timeout: PROBE_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });
        if (run.error !== undefined || run.signal !== null) {
          throw new Error(
            `the probe of ${filter} did not end: ${run.error?.message ?? `signal ${run.signal}`}`,
          );
        }
        return run;
      },
      { checkout: dir, runnerTemp },
    );
  } finally {
    const problems = [removeTree(dir), removeTree(runnerTemp)].filter(
      (problem): problem is string => problem !== undefined,
    );
    if (problems.length > 0) cleanupError = new Error(problems.join("; "));
  }
  if (cleanupError !== undefined) throw cleanupError;
}

/** The exit status and the one `PROBE-RESULTS` record of a json probe run of `filter`. */
function probeRecord(
  runProbe: (filter: string, reporter: string) => SpawnSyncReturns<string>,
  filter: string,
): { readonly status: number | null; readonly record: unknown } {
  const run = runProbe(filter, "json");
  const records = run.stdout.split("\n").filter((line) => line.startsWith("PROBE-RESULTS {"));
  expect(records, `one result record for ${filter}`).toHaveLength(1);
  return { status: run.status, record: JSON.parse(records[0].slice("PROBE-RESULTS ".length)) };
}

describe("on-demand CI", () => {
  it("keeps the release workflow available for tagged and manual releases", () => {
    expect(load("release-cli.yml").hasIn(["on", "workflow_dispatch", "inputs", "tag"])).toBe(true);
  });
  it("never starts routine CI for a push, open, update or timer", () => {
    for (const file of workflowFiles) {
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
    const permissions = ci.get("permissions", true);
    for (const id of REQUIRED_PRODUCERS) {
      const job = ["jobs", id];
      expect(ci.getIn([...job, "if"]), id).toBeUndefined();
      expect(ci.getIn([...job, "continue-on-error"]) ?? false, id).toBe(false);
      if (id !== "request") expect(ci.getIn([...job, "needs"]), id).toBe("request");
      const access = ci.getIn([...job, "permissions"], true) ?? permissions;
      expect(isMap(access) && access.toJSON(), id).toEqual({ contents: "read" });
    }
    expect(ci.getIn([...gate, "if"])).toBe("always()");
    expect(ci.getIn([...gate, "name"])).toBe("Full CI");
    expect(ci.getIn([...gate, "continue-on-error"]) ?? false).toBe(false);
    const access = ci.getIn([...gate, "permissions"], true);
    expect(isMap(access) && access.toJSON()).toEqual({});
    const names = [...REQUIRED_PRODUCERS, "gate"].map((id) => ci.getIn(["jobs", id, "name"]) ?? id);
    expect(new Set(names).size).toBe(names.length);
  });

  it("includes every producer in the required result", () => {
    const needs = ci.getIn([...gate, "needs"], true);
    if (!isSeq(needs)) throw new Error("The full gate has no dependencies");
    expect(producerIds().sort()).toEqual(REQUIRED_PRODUCERS);
    expect(needs.items.map(String).sort()).toEqual(REQUIRED_PRODUCERS);
  });

  it(
    "passes any attempt only when every required job passed",
    () => {
      expectRequiredStep(ci.getIn(fullCiStep, true));
      expect(ci.getIn([...fullCiStep, "shell"])).toBe("node {0}");
      expect(ci.getIn([...fullCiStep, "env", "RESULTS"])).toBe("${{ toJSON(needs) }}");
      expect(decide(complete, "1")).toBe(0);
      expect(decide({ ...complete, portable: { result: "failure" } }, "2")).toBe(1);
      const cases: Array<{
        readonly needs: Readonly<Record<string, { readonly result?: string }>>;
        readonly attempt: string;
        readonly expected: number;
        readonly label: string;
      }> = [
        ...["1", "2", "3"].map((attempt) => ({
          needs: complete,
          attempt,
          expected: 0,
          label: `complete, attempt ${attempt}`,
        })),
        ...REQUIRED_PRODUCERS.flatMap((id) => {
          const { [id]: _omitted, ...incomplete } = complete;
          return [
            { needs: incomplete, attempt: "2", expected: 1, label: `without ${id}` },
            ...["failure", "skipped", "cancelled"].map((result) => ({
              needs: { ...complete, [id]: { result } },
              attempt: "2",
              expected: 1,
              label: `${id} ${result}, attempt 2`,
            })),
          ];
        }),
        {
          needs: { ...complete, portable: {} },
          attempt: "2",
          expected: 1,
          label: "portable missing result, attempt 2",
        },
        {
          needs: { ...complete, extra: { result: "failure" } },
          attempt: "2",
          expected: 1,
          label: "extra failure, attempt 2",
        },
      ];
      const statuses = decideBatch(cases);
      for (const [index, entry] of cases.entries()) {
        expect(statuses[index], entry.label).toBe(entry.expected);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("rejects empty and option-like probe filters before installing dependencies", () => {
    const validation = ["jobs", "probe", "steps", 0];
    expect(probe.getIn([...validation, "shell"])).toBe("node {0}");
    const command = probe.getIn([...validation, "run"]);
    expect(runDecision(command, { PROBE_TESTS: "--help" })).toBe(2);
    expect(runDecision(command, { PROBE_TESTS: "cli/test/unit/bundle.test.ts" })).toBe(0);
    const cases: ReadonlyArray<{ readonly filter: string; readonly expected: number }> = [
      ...["", "  ", "--help", " --help", "-t"].map((filter) => ({ filter, expected: 2 })),
      { filter: "cli/test/unit/bundle.test.ts", expected: 0 },
    ];
    const statuses = runDecisions(
      command,
      cases.map(({ filter }) => ({ PROBE_TESTS: filter })),
    );
    for (const [index, entry] of cases.entries()) {
      expect(statuses[index], JSON.stringify(entry.filter)).toBe(entry.expected);
    }
  });

  it(
    "isolates global state and matches Node exit semantics in batched workflow decisions",
    () => {
      expect(runDecisions("process.exit(1)", [])).toEqual([]);
      const expectedOverflow = runDecision("process.exit(256)", {});
      expect(expectedOverflow).toBe(process.platform === "win32" ? 256 : 0);
      const exitScript = [
        'if (process.env.CASE === "no-arg") { process.exitCode = 2; process.exit(); }',
        'if (process.env.CASE === "undef") { process.exitCode = 2; process.exit(undefined); }',
        'if (process.env.CASE === "null") { process.exitCode = 2; process.exit(null); }',
        'if (process.env.CASE === "console") { process.exitCode = 2; process.exit(console.error("empty")); }',
        'if (process.env.CASE === "caught-exit") { try { process.exit(0); } catch { process.exit(1); } }',
        'if (process.env.CASE === "invalid-caught") { try { process.exit(false); } catch (e) { process.exit(e.code === "ERR_INVALID_ARG_TYPE" ? 7 : 9); } }',
        'if (process.env.CASE === "invalid-uncaught") { process.exit(false); }',
        'if (process.env.CASE === "overflow") { process.exit(256); }',
        'if (process.env.CASE === "global-process") { global.process.exit(0); }',
        'if (process.env.CASE === "set-immediate") { setImmediate(() => process.exit(0)); }',
        'if (process.env.CASE === "hrtime-bigint") { process.hrtime.bigint(); process.exit(0); }',
        'if (process.env.CASE === "require-process") { require("node:process").exit(2); }',
      ].join("\n");
      expect(
        runDecisions(
          exitScript,
          [
            "no-arg",
            "undef",
            "null",
            "console",
            "caught-exit",
            "invalid-caught",
            "invalid-uncaught",
            "overflow",
            "global-process",
            "set-immediate",
            "hrtime-bigint",
            "require-process",
          ].map((name) => ({ CASE: name })),
        ),
      ).toEqual([2, 0, 0, 0, 0, 7, 1, expectedOverflow, 0, 0, 0, 2]);
      expect(
        runDecisions(
          [
            'const fs = require("node:fs");',
            "if (globalThis.__leaked || process.__leaked || console.__leaked || fs.__leaked) process.exit(1);",
            "globalThis.__leaked = 1;",
            "process.__leaked = 1;",
            "console.__leaked = 1;",
            "fs.__leaked = 1;",
          ].join("\n"),
          [{}, {}],
        ),
      ).toEqual([0, 0]);
      const envKey = "CI_POLICY_BATCH_INHERITED_KEY";
      const previousEnvValue = process.env[envKey];
      process.env[envKey] = "present";
      try {
        expect(
          runDecisions(
            `process.exit(Object.hasOwn(process.env, ${JSON.stringify(envKey)}) ? 0 : 3);`,
            [{}, { [envKey]: undefined }],
          ),
        ).toEqual([0, 3]);
      } finally {
        if (previousEnvValue === undefined) delete process.env[envKey];
        else process.env[envKey] = previousEnvValue;
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "executes the requested probe file on all runner operating systems",
    () => {
      inProbeSandbox((runProbe, { checkout: sandbox }) => {
        const passed = runProbe("selected.test.js", "default");
        expect(passed.status, passed.stdout + passed.stderr).toBe(0);
        expect(readFileSync(join(sandbox, "selected.ran"), "utf8")).toBe("yes");
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "executes no probe file other than the requested one",
    () => {
      inProbeSandbox((runProbe) => {
        const failed = runProbe("unrelated.test.js", "default");
        expect(failed.status).toBe(1);
        expect(failed.stdout + failed.stderr).toContain("wrong selection");
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints one result record when a probe asks for the json reporter",
    () => {
      // The record goes to the log: the probe uploads no artifact.
      expect(JSON.stringify(probe.toJSON())).not.toContain("actions/upload-artifact");
      inProbeSandbox((runProbe, { checkout: sandbox, runnerTemp }) => {
        expect(probeRecord(runProbe, "selected.test.js")).toEqual({
          status: 0,
          record: { fileErrors: 0, tests: [{ title: "selected", status: "passed" }] },
        });
        expect(readFileSync(join(sandbox, "selected.ran"), "utf8")).toBe("yes");
        // The report stays out of the checkout, whose tree-clean guard counts every new file.
        expect(existsSync(join(sandbox, "probe-report.json")), "report in the checkout").toBe(
          false,
        );
        expect(existsSync(join(runnerTemp, "probe-report.json")), "report in RUNNER_TEMP").toBe(
          true,
        );
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  // A file that fails to load and a file whose worker died each count as a file error.
  it.each([
    ["a load failure", "broken.test.js", { status: 1, record: { fileErrors: 1, tests: [] } }],
    [
      "a worker crash",
      "killed.test.js",
      { status: 1, record: { fileErrors: 1, tests: [{ title: "crash", status: "pending" }] } },
    ],
  ])(
    "counts %s in the json record as a file error",
    (_name, file, expected) => {
      inProbeSandbox((runProbe) => expect(probeRecord(runProbe, file)).toEqual(expected));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "counts a worker crash after a failure in the json record as a file error",
    () => {
      inProbeSandbox((runProbe) =>
        expect(probeRecord(runProbe, "mixed.test.js")).toMatchObject({
          status: 1,
          record: { fileErrors: 1 },
        }),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "counts no file error for a module that completes with a failed test",
    () => {
      inProbeSandbox((runProbe) =>
        expect(probeRecord(runProbe, "unrelated.test.js")).toEqual({
          status: 1,
          record: { fileErrors: 0, tests: [{ title: "must not run", status: "failed" }] },
        }),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "counts a worker that dies in afterAll after a recorded failure as a file error",
    () => {
      inProbeSandbox((runProbe) =>
        expect(probeRecord(runProbe, "failcrash.test.js")).toEqual({
          status: 1,
          record: { fileErrors: 1, tests: [{ title: "fails", status: "failed" }] },
        }),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "counts only the crashed row when two projects run one file",
    () => {
      inProbeSandbox((runProbe) => {
        expect(probeRecord(runProbe, "twin.check.js")).toEqual({
          status: 1,
          record: {
            fileErrors: 1,
            tests: [
              { title: "fails", status: "failed" },
              { title: "fails", status: "failed" },
            ],
          },
        });
      }, TWIN_CONFIG);
    },
    SPAWN_TIMEOUT_MS,
  );
});

function workflowJobs(file: string, workflow: Document = load(file)) {
  const fileJobs = workflow.get("jobs", true);
  if (!isMap(fileJobs)) throw new Error(`Missing jobs in ${file}`);
  return fileJobs.items.map(({ key, value }) => {
    const sequence = isMap(value) ? value.get("steps", true) : undefined;
    const jobSteps = isAlias(sequence) ? sequence.resolve(workflow) : sequence;
    return {
      file,
      job: String(key),
      env: stepField(value, ["env", "BUN_INSTALL_CACHE_DIR"]),
      steps: isSeq(jobSteps) ? jobSteps.items : [],
    };
  });
}

function expectRequiredStep(step: unknown): void {
  expect(stepField(step, ["if"])).toBe("");
  expect(["", "false"]).toContain(stepField(step, ["continue-on-error"]));
}

function expectCheckout(steps: ReadonlyArray<unknown>, fullHistory: boolean): void {
  const checkouts = steps.filter((step) =>
    stepField(step, ["uses"]).startsWith("actions/checkout@"),
  );
  expect(checkouts).toHaveLength(1);
  const [source] = checkouts;
  expectRequiredStep(source);
  expect(stepField(source, ["uses"])).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(stepField(source, ["with", "persist-credentials"])).toBe("false");
  expect(stepField(source, ["with", "ref"])).toBe("");
  expect(stepField(source, ["with", "sparse-checkout"])).toBe("");
  if (fullHistory) expect(stepField(source, ["with", "fetch-depth"])).toBe("0");
  expect(steps.indexOf(source)).toBeLessThan(
    steps.findIndex((step) => stepField(step, ["uses"]) === CI_SETUP_ACTION),
  );
}

it("Full CI requires each Linux and Windows shard on the first attempt and on retries", () => {
  const legacy = successes([...OTHER_PRODUCERS, "portable-linux-unit", "portable-windows-unit"]);
  expect(decide(legacy, "1"), "only aggregate results, attempt 1").toBe(1);
  const cases: Array<{
    readonly needs: Readonly<Record<string, { readonly result?: string }>>;
    readonly attempt: string;
    readonly label: string;
  }> = [
    ...["1", "2"].flatMap((attempt) => [
      { needs: legacy, attempt, label: `only aggregate results, attempt ${attempt}` },
      ...SHARD_IDS.map((id) => {
        const { [id]: _omitted, ...incomplete } = complete;
        return {
          needs: { ...legacy, ...incomplete },
          attempt,
          label: `without ${id}, attempt ${attempt}`,
        };
      }),
    ]),
    ...SHARD_IDS.flatMap((id) =>
      ["failure", "skipped", "cancelled"].map((result) => ({
        needs: { ...complete, [id]: { result } },
        attempt: "1",
        label: `${id} ${result}, attempt 1`,
      })),
    ),
  ];
  const statuses = decideBatch(cases);
  for (const [index, entry] of cases.entries()) {
    expect(statuses[index], entry.label).toBe(1);
  }

  const producers = workflowJobs("parity.yml", ci);
  const units = producers.flatMap(({ job, steps }) =>
    steps.filter((step) => /\btest:unit\b/.test(stepField(step, ["run"]))).map(() => job),
  );
  expect(units.sort()).toEqual([...SHARD_IDS, ...DEDICATED_PROJECT_IDS].sort());
  expect(ci.get("defaults")).toBeUndefined();
  for (const { id, fraction, first, os, runner, timeout } of UNIT_SHARDS) {
    const job = ["jobs", id];
    expect(ci.getIn([...job, "strategy"]), id).toBeUndefined();
    expect(ci.getIn([...job, "defaults"]), id).toBeUndefined();
    expect(ci.getIn([...job, "name"]), id).toBe(`portable (${runner}) unit ${fraction}`);
    expect(ci.getIn([...job, "runs-on"]), id).toBe(runner);
    expect(ci.getIn([...job, "timeout-minutes"]), id).toBe(timeout);
    expect(ci.getIn([...job, "env", "SHARD"]), id).toBe(fraction);
    const steps = producers.find((producer) => producer.job === id)?.steps ?? [];
    expect(steps, id).toHaveLength(3);
    if (!first) {
      const shared = producers.find((producer) => producer.job === `portable-${os}-unit-1`);
      expect(steps, id).toBe(shared?.steps);
    }
    expectCheckout(steps, false);
    const [source, setup, unit] = steps;
    expect(stepField(source, ["with", "fetch-depth"]), id).toBe("1");
    expectRequiredStep(setup);
    expect(stepField(setup, ["uses"]), id).toBe(CI_SETUP_ACTION);
    expectRequiredStep(unit);
    expect(stepField(unit, ["shell"]), id).toBe("");
    expect(stepField(unit, ["working-directory"]), id).toBe("");
    expect(stepField(unit, ["env"]), id).toBe("");
    expect(stepField(unit, ["run"]), id).toBe(
      "bun run test:unit --project unit --shard=${{ env.SHARD }}",
    );
  }
  for (const { id, name, runner, timeout, fullHistory, project } of DEDICATED_PROJECT_JOBS) {
    const job = ["jobs", id];
    expect(ci.getIn([...job, "strategy"]), id).toBeUndefined();
    expect(ci.getIn([...job, "defaults"]), id).toBeUndefined();
    expect(ci.getIn([...job, "name"]), id).toBe(name);
    expect(ci.getIn([...job, "runs-on"]), id).toBe(runner);
    expect(ci.getIn([...job, "timeout-minutes"]), id).toBe(timeout);
    const steps = producers.find((producer) => producer.job === id)?.steps ?? [];
    expect(steps, id).toHaveLength(3);
    expectCheckout(steps, fullHistory);
    const [source, setup, runStep] = steps;
    if (!fullHistory) expect(stepField(source, ["with", "fetch-depth"]), id).toBe("1");
    expectRequiredStep(setup);
    expect(stepField(setup, ["uses"]), id).toBe(CI_SETUP_ACTION);
    expectRequiredStep(runStep);
    expect(stepField(runStep, ["shell"]), id).toBe("");
    expect(stepField(runStep, ["working-directory"]), id).toBe("");
    expect(stepField(runStep, ["env"]), id).toBe("");
    expect(stepField(runStep, ["run"]), id).toBe(`bun run test:unit --project ${project}`);
  }
  const diagnostic = workflowJobs("probe.yml", probe).find(({ job: id }) => id === "probe");
  expectCheckout(diagnostic?.steps ?? [], true);
  expect(probe.getIn(["jobs", "probe", "name"]) ?? "probe").not.toBe("Full CI");
});

it("checks generated files on Windows only through prepack in portable-windows-checks", () => {
  const steps = ci.getIn(["jobs", "portable-windows-checks", "steps"], true);
  if (!isSeq(steps)) throw new Error("Missing portable-windows-checks steps");
  const runs = steps.items.map((step) => stepField(step, ["run"]));
  expect(runs.filter((run) => /\bcheck:generated\b/.test(run))).toEqual([]);
  expect(runs.filter((run) => /\bbun pm pack\b/.test(run))).toHaveLength(1);
  const manifest: unknown = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  const prepack =
    typeof manifest === "object" &&
    manifest !== null &&
    "scripts" in manifest &&
    typeof manifest.scripts === "object" &&
    manifest.scripts !== null &&
    "prepack" in manifest.scripts
      ? manifest.scripts.prepack
      : undefined;
  expect(
    typeof prepack === "string" ? prepack.split("&&").map((part) => part.trim()) : [],
  ).toContain("bun run check:generated");
});

function exerciseCiGuards(guard: unknown, pin: unknown, verify: unknown): void {
  const dir = tempDir("ci-warm-");
  for (const ref of [
    "refs/heads/main",
    "refs/heads/Main",
    "refs/heads/main-fix",
    "refs/tags/main",
  ]) {
    const run = runBashStep(stepField(guard, ["run"]), dir, { GITHUB_REF: ref });
    if (ref === "refs/heads/main") expect(run.status, run.stderr).toBe(0);
    else expect(run.status, ref).toBeGreaterThan(0);
  }

  const version = "9.8.7";
  const manifest = join(dir, "SoT", "toolchain.json");
  mkdirSync(join(dir, "SoT"));
  const outputs = join(dir, "github-output");
  const envFile = join(dir, "github-env");
  const cacheDir = stepField(pin, ["env", "CACHE_DIR"]).replace("${{ runner.temp }}", dir);
  const readPin = (os: string, verified = version) => {
    writeFileSync(manifest, JSON.stringify({ tools: { bun: { floor: "1.0.0", verified } } }));
    writeFileSync(outputs, "");
    writeFileSync(envFile, "");
    return runBashStep(stepField(pin, ["run"]), dir, {
      RUNNER_OS: os,
      CACHE_DIR: cacheDir,
      GITHUB_OUTPUT: outputs,
      GITHUB_ENV: envFile,
    });
  };
  expect(readPin("Linux").status, "missing root lock").toBeGreaterThan(0);
  writeFileSync(join(dir, "bun.lock"), "{}\n");
  for (const os of ["Linux", "Windows"]) {
    const run = readPin(os);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const fields = readFileSync(outputs, "utf8").trim().split("\n");
    expect(fields).toContain(`bun-version=${version}`);
    expect(fields).toContain(`runtime-path=~/.bun/bin/bun${os === "Windows" ? ".exe" : ""}`);
    expect(fields).toContain(`cache-dir=${cacheDir}`);
    expect(readFileSync(envFile, "utf8").trim()).toBe(`BUN_INSTALL_CACHE_DIR=${cacheDir}`);
  }
  expect(readPin("Linux", "latest").status, "unverified Bun release").toBeGreaterThan(0);
  for (const actual of [version, "9.8.6", ""]) {
    const run = runBashStep(stepField(verify, ["run"]), dir, {
      EXPECTED_VERSION: version,
      ACTUAL_VERSION: actual,
    });
    if (actual === version) expect(run.status, run.stderr).toBe(0);
    else expect(run.status, `installed Bun '${actual}'`).toBeGreaterThan(0);
  }
}

it("Only the manual main workflow saves the two CI layers", () => {
  const warmer = "warm-ci.yml";
  const actionFile = join(checkout, CI_SETUP_ACTION, "action.yml");
  expect(existsSync(join(workflows, warmer)), warmer).toBe(true);
  expect(existsSync(actionFile), actionFile).toBe(true);
  const warm = load(warmer);
  const events = warm.get("on", true);
  expect(isMap(events) && events.items.map(({ key }) => String(key))).toEqual([
    "workflow_dispatch",
  ]);
  const writers = workflowJobs(warmer, warm);
  expect(writers).toHaveLength(1);
  const [writer] = writers;
  if (!writer) throw new Error("Missing cache writer");
  const job = ["jobs", writer.job];
  expect(warm.getIn([...job, "name"]) ?? writer.job).not.toBe("Full CI");
  const permissions = warm.getIn([...job, "permissions"], true) ?? warm.get("permissions", true);
  expect(isMap(permissions) && permissions.toJSON()).toEqual({ contents: "read" });
  expect(warm.getIn(["concurrency", "group"])).toMatch(/^[\w-]+$/);
  expect(warm.getIn(["concurrency", "cancel-in-progress"]) ?? false).toBe(false);
  expect(warm.getIn([...job, "runs-on"])).toBe("${{ matrix.os }}");
  const matrix = warm.getIn([...job, "strategy", "matrix"], true);
  if (!isMap(matrix)) throw new Error("Missing cache writer matrix");
  expect(matrix.items).toHaveLength(1);
  const runners = matrix.get("os", true);
  expect(isSeq(runners) && runners.items.map(String).sort()).toEqual([
    "macos-26",
    "ubuntu-24.04",
    "ubuntu-24.04-arm",
    "windows-2025",
  ]);
  const [guard] = writer.steps;
  expectRequiredStep(guard);
  expect(stepField(guard, ["shell"])).toBe("bash");
  expectCheckout(writer.steps, false);

  const action = parseDocument(readFileSync(actionFile, "utf8"));
  expect(action.getIn(["runs", "using"])).toBe("composite");
  const steps = action.getIn(["runs", "steps"], true);
  if (!isSeq(steps)) throw new Error("Missing CI setup steps");
  const actions = (items: ReadonlyArray<unknown>) =>
    items.filter((step) => stepField(step, ["uses"]) !== "");
  const setupActions = actions(steps.items);
  const [runtime, setup, packages] = setupActions;
  expect(setupActions.map((step) => stepField(step, ["uses"]))).toEqual([
    expect.stringMatching(/^actions\/cache\/restore@[a-f0-9]{40}$/),
    expect.stringMatching(/^oven-sh\/setup-bun@[a-f0-9]{40}$/),
    expect.stringMatching(/^actions\/cache\/restore@[a-f0-9]{40}$/),
  ]);
  for (const step of steps.items) expectRequiredStep(step);
  const [pin] = steps.items;
  expect(stepField(pin, ["id"])).toBe("pin");
  expect(stepField(pin, ["shell"])).toBe("bash");
  expect(stepField(pin, ["env", "CACHE_DIR"])).toBe("${{ runner.temp }}/bun-install-cache");
  const version = "${{ steps.pin.outputs.bun-version }}";
  expect(stepField(setup, ["with", "bun-version"])).toBe(version);
  expect(stepField(setup, ["with", "no-cache"])).toBe("true");
  const verify = steps.items.find(
    (step) => stepField(step, ["env", "EXPECTED_VERSION"]) === version,
  );
  expect(steps.items.indexOf(verify)).toBeGreaterThan(steps.items.indexOf(setup));
  expect(stepField(verify, ["shell"])).toBe("bash");
  expect(stepField(verify, ["env", "ACTUAL_VERSION"])).toBe(
    "${{ steps.setup.outputs.bun-version }}",
  );
  expect(stepField(setup, ["id"])).toBe("setup");
  if (process.platform !== "win32") exerciseCiGuards(guard, pin, verify);

  const install = steps.items.at(-1);
  expect(stepField(install, ["run"]).trim()).toBe("bun install --frozen-lockfile");
  expect(stepField(install, ["working-directory"])).toBe("");
  expect(stepField(install, ["env", "BUN_INSTALL_CACHE_DIR"])).toBe("");
  const identity = `\${{ runner.os }}-\${{ runner.arch }}-${version}`;
  const packagePrefix = `bun-packages-${identity}-`;
  expect(stepField(runtime, ["with", "key"])).toBe(`bun-runtime-${identity}`);
  expect(stepField(runtime, ["with", "restore-keys"])).toBe("");
  expect(stepField(packages, ["with", "key"])).toBe(
    `${packagePrefix}\${{ hashFiles('bun.lock') }}`,
  );
  expect(["", packagePrefix]).toContain(stepField(packages, ["with", "restore-keys"]).trim());

  const [, reader, ...saves] = actions(writer.steps);
  expectRequiredStep(reader);
  expect(stepField(reader, ["uses"])).toBe(CI_SETUP_ACTION);
  expect(stepField(reader, ["id"])).toBe("bun");
  expect(saves).toHaveLength(2);
  for (const [layer, restore, field] of [
    ["runtime", runtime, "runtime-path"],
    ["packages", packages, "cache-dir"],
  ] as const) {
    expect(stepField(restore, ["id"])).toBe(layer);
    expect(["", "false"]).toContain(stepField(restore, ["with", "lookup-only"]));
    expect(["", "false"]).toContain(stepField(restore, ["with", "fail-on-cache-miss"]));
    const path = `\${{ steps.pin.outputs.${field} }}`;
    expect(stepField(restore, ["with", "path"])).toBe(path);
    const output = (name: string) => action.getIn(["outputs", `${layer}-${name}`, "value"]);
    expect(output("path")).toBe(path);
    expect(output("key")).toBe(`\${{ steps.${layer}.outputs.cache-primary-key }}`);
    expect(output("hit")).toBe(`\${{ steps.${layer}.outputs.cache-hit }}`);
    const save = saves.find(
      (step) => stepField(step, ["with", "key"]) === `\${{ steps.bun.outputs.${layer}-key }}`,
    );
    expect(stepField(save, ["uses"])).toMatch(/^actions\/cache\/save@[a-f0-9]{40}$/);
    expect(stepField(save, ["with", "path"])).toBe(`\${{ steps.bun.outputs.${layer}-path }}`);
    const condition = stepField(save, ["if"])
      .replace(/^\$\{\{|\}\}$/g, "")
      .trim();
    expect(condition.replace(/^success\(\)\s*&&\s*/, "")).toBe(
      `steps.bun.outputs.${layer}-hit != 'true'`,
    );
  }

  for (const { file, job: id, steps: jobSteps } of [
    ...workflowJobs("parity.yml", ci),
    ...workflowJobs("probe.yml", probe),
  ]) {
    const refs = actions(jobSteps).map((step) => stepField(step, ["uses"]));
    expect(refs, `${file} ${id}`).not.toContain(SETUP_ACTION);
    expect(
      refs.filter((ref) => /^(?:actions\/cache(?:\/save)?|oven-sh\/setup-bun)@/.test(ref)),
    ).toEqual([]);
    if (jobSteps.some((step) => RUNS_BUN.test(stepField(step, ["run"])))) {
      const readers = jobSteps.filter((step) => stepField(step, ["uses"]) === CI_SETUP_ACTION);
      expect(readers, `${file} ${id}`).toHaveLength(1);
      expectRequiredStep(readers[0]);
    }
  }
});

describe("Bun setup action", () => {
  const action = parseDocument(readFileSync(join(checkout, SETUP_ACTION, "action.yml"), "utf8"));
  const stepList = action.getIn(["runs", "steps"], true);
  if (!isSeq(stepList)) throw new Error("Missing the steps of the Bun setup action");
  const steps = stepList.items;
  const pin = steps.findIndex((step) => stepField(step, ["id"]) === "pin");
  const setup = steps.findIndex((step) =>
    stepField(step, ["uses"]).startsWith("oven-sh/setup-bun@"),
  );
  const cache = steps.findIndex((step) =>
    stepField(step, ["uses"]).startsWith("actions/cache/restore@"),
  );
  const PIN_OUTPUT = "${{ steps.pin.outputs.bun-version }}";
  const CACHE_DIR = stepField(steps[pin], ["env", "CACHE_DIR"]);

  it("sets up the Bun of SoT/toolchain.json and keys and places its cache by the pin step", () => {
    expect(pin, "the pin step runs first").toBe(0);
    expect(setup, "setup-bun runs after the pin step").toBeGreaterThan(pin);
    expect(cache, "the cache restore runs after setup-bun").toBeGreaterThan(setup);
    expect(stepField(steps[setup], ["with", "bun-version"])).toBe(PIN_OUTPUT);
    expect(stepField(steps[cache], ["with", "key"])).toBe(
      `bun-packages-\${{ runner.os }}-\${{ runner.arch }}-${PIN_OUTPUT}-\${{ hashFiles('bun.lock') }}`,
    );
    expect(stepField(steps[cache], ["with", "restore-keys"]).trim()).toBe(
      `bun-packages-\${{ runner.os }}-\${{ runner.arch }}-${PIN_OUTPUT}-`,
    );
    expect(stepField(steps[cache], ["with", "path"])).toBe("${{ steps.pin.outputs.cache-dir }}");
    expect(String(action.getIn(["outputs", "bun-version", "value"]))).toBe(PIN_OUTPUT);
    expect(CACHE_DIR).toBe("${{ runner.temp }}/bun-install-cache");
  });

  it.skipIf(process.platform === "win32").each([
    {
      label: "writes the verified pin of the checkout and the cache folder",
      manifest: undefined,
      version: verifiedVersion("bun"),
      error: undefined,
    },
    {
      label: "writes the verified pin, not the floor",
      manifest: { tools: { bun: { floor: "1.0.0", verified: "9.8.7" } } },
      version: "9.8.7",
      error: undefined,
    },
    {
      label: "refuses a manifest without a verified Bun version",
      manifest: { tools: { bun: { floor: "1.0.0" } } },
      version: undefined,
      error: "::error::SoT/toolchain.json has no verified Bun version: 'null'",
    },
    {
      label: "refuses a verified Bun version that is not an exact release",
      manifest: { tools: { bun: { verified: "latest" } } },
      version: undefined,
      error: "::error::SoT/toolchain.json has no verified Bun version: 'latest'",
    },
  ])("pin step $label", ({ manifest, version, error }) => {
    const dir = tempDir("ci-bun-pin-");
    mkdirSync(join(dir, "SoT"));
    const toolchain = join(dir, "SoT", "toolchain.json");
    if (manifest === undefined) {
      writeFileSync(toolchain, readFileSync(join(checkout, "SoT", "toolchain.json")));
    } else {
      writeFileSync(toolchain, JSON.stringify(manifest));
    }
    const runnerTemp = join(dir, "runner-temp");
    const outputs = join(dir, "github-output");
    const envFile = join(dir, "github-env");
    writeFileSync(outputs, "");
    writeFileSync(envFile, "");
    const cacheDir = CACHE_DIR.replace("${{ runner.temp }}", runnerTemp);
    const step = runBashStep(stepField(steps[pin], ["run"]), dir, {
      CACHE_DIR: cacheDir,
      GITHUB_OUTPUT: outputs,
      GITHUB_ENV: envFile,
    });
    if (error === undefined) {
      expect(step.status, step.stdout + step.stderr).toBe(0);
      expect(readFileSync(outputs, "utf8")).toBe(
        `bun-version=${version ?? ""}\ncache-dir=${cacheDir}\n`,
      );
      expect(readFileSync(envFile, "utf8")).toBe(`BUN_INSTALL_CACHE_DIR=${cacheDir}\n`);
    } else {
      expect(step.status).toBe(1);
      expect(step.stdout).toContain(error);
      expect(readFileSync(outputs, "utf8") + readFileSync(envFile, "utf8")).toBe("");
    }
  });

  it("installs the locked dependencies as its last step, after the cache restore", () => {
    const install = steps.length - 1;
    expect(install).toBeGreaterThan(cache);
    expect(stepField(steps[install], ["run"])).toBe("bun install --frozen-lockfile");
    expect(stepField(steps[install], ["shell"])).toBe("bash");
    expect(stepField(steps[install], ["if"])).toBe("");
    expect(stepField(steps[install], ["env"])).toBe("");
  });

  it("leaves the root install and its cache folder to the action in every workflow job", () => {
    const allJobs = workflowFiles.flatMap((file) => workflowJobs(file));
    const faults = allJobs.flatMap(({ file, job, env, steps: jobSteps }) => [
      ...(env === CACHE_DIR ? [`${file} ${job} sets the root cache folder in its env`] : []),
      ...jobSteps.flatMap((step, index) => [
        ...(/^\s*bun install --frozen-lockfile\s*$/m.test(stepField(step, ["run"]))
          ? [`${file} ${job} step ${String(index)} runs the root install`]
          : []),
        ...(stepField(step, ["env", "BUN_INSTALL_CACHE_DIR"]) === CACHE_DIR
          ? [`${file} ${job} step ${String(index)} sets the root cache folder`]
          : []),
      ]),
    ]);
    expect(faults, "the Bun setup action owns the root install and its cache folder").toEqual([]);
  });

  it("sets up Bun once, after a full checkout and before the first step that runs bun, in each job that runs bun", () => {
    const allJobs = workflowFiles.flatMap((file) => workflowJobs(file));
    const bunJobs = allJobs.filter(({ steps: jobSteps }) =>
      jobSteps.some((step) => RUNS_BUN.test(stepField(step, ["run"]))),
    );
    expect(bunJobs.length).toBeGreaterThan(0);
    const faults = bunJobs.flatMap(({ file, job, steps: jobSteps }) => {
      const name = `${file} ${job}`;
      const uses = jobSteps.map((step) => stepField(step, ["uses"]));
      const firstBun = jobSteps.findIndex((step) => RUNS_BUN.test(stepField(step, ["run"])));
      const setupSteps = uses.flatMap((ref, index) =>
        ref === SETUP_ACTION || (file !== "release-cli.yml" && ref === CI_SETUP_ACTION)
          ? [index]
          : [],
      );
      const setupStep = setupSteps[0] ?? -1;
      const checkoutStep = uses.findIndex((ref) => ref.startsWith("actions/checkout@"));
      if (setupSteps.length !== 1) {
        return [
          `${name} runs bun in step ${String(firstBun)} but uses the Bun setup action ${String(setupSteps.length)} times, not once`,
        ];
      }
      return [
        ...(setupStep > firstBun
          ? [
              `${name} runs bun in step ${String(firstBun)} before the Bun setup in step ${String(setupStep)}`,
            ]
          : []),
        ...(checkoutStep === -1 || checkoutStep > setupStep
          ? [`${name} has no checkout before the Bun setup`]
          : []),
        ...(stepField(jobSteps[checkoutStep], ["with", "sparse-checkout"]) === ""
          ? []
          : [`${name} checks out sparsely before the Bun setup`]),
      ];
    });
    expect(faults).toEqual([]);
  });
});

describe("golden prove-red steps", () => {
  const PROVE_RED = "cli/scripts/prove-red.sh";

  it.each([
    ["golden-dryrun", "golden:dryrun", "dryrun.json"],
    ["golden-mutation", "golden:mutation", "mutation.json"],
  ])("runs the shared prove-red script in the %s job", (job, script, goldenFile) => {
    const steps = ci.getIn(["jobs", job, "steps"], true);
    if (!isSeq(steps)) throw new Error(`Missing ${job} steps`);
    const proofs = steps.items.filter((step) => /prove-red/.test(stepField(step, ["run"])));
    expect(proofs.map((step) => stepField(step, ["run"]))).toEqual([`bash ${PROVE_RED} ${script}`]);
    expect(stepField(proofs[0], ["if"])).toBe("");
    const filter = stepField(proofs[0], ["env", "GOLDEN_FILTER"]);
    expect(filter).not.toBe("");
    const golden = readGolden(join(checkout, "cli", "test", "goldens", goldenFile));
    const matches = Object.keys(golden.cases).filter((label) => new RegExp(filter).test(label));
    expect(matches).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32").each([
    {
      label: "passes when the suite exits 1 with its proof line",
      status: 1,
      line: "prove-red OK: golden-dryrun compared 2 case(s) and detected 2 planted comparator mismatch(es); intentionally exiting 1",
      error: undefined,
    },
    {
      label: "fails when the suite exits 0",
      status: 0,
      line: "prove-red OK: golden-dryrun compared 2 case(s)",
      error: "::error::prove-red unexpectedly exited 0",
    },
    {
      label: "fails when the suite fails without its proof line",
      status: 1,
      line: "prove-red FAILED: golden-dryrun compared 2 case(s) and detected 0 comparator mismatch(es)",
      error: "::error::prove-red failed without proving the planted mismatch",
    },
    {
      label: "fails on the proof line of another suite",
      status: 1,
      line: "prove-red OK: golden-mutation compared 2 case(s)",
      error: "::error::prove-red failed without proving the planted mismatch",
    },
  ])("prove-red script $label", ({ status, line, error }) => {
    const dir = tempDir("ci-prove-red-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const script = join(dir, "with space", "prove-red.sh");
    mkdirSync(join(dir, "with space"));
    copyFileSync(join(checkout, PROVE_RED), script);
    const calls = join(dir, "bun-calls");
    writeFileSync(
      join(bin, "bun"),
      '#!/bin/sh\nprintf "%s\\n" "$*" > "$BUN_CALLS"\necho "$FAKE_LINE" >&2\nexit "$FAKE_STATUS"\n',
      { mode: 0o755 },
    );
    const step = runBashStep('bash "$PROVE_RED_SCRIPT" golden:dryrun', dir, {
      PROVE_RED_SCRIPT: script,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      BUN_CALLS: calls,
      FAKE_LINE: line,
      FAKE_STATUS: String(status),
    });
    expect(readFileSync(calls, "utf8")).toBe("run golden:dryrun --prove-red\n");
    expect(step.stdout).toContain(line);
    if (error === undefined) {
      expect(step.status, step.stdout).toBe(0);
      expect(step.stdout).not.toContain("::error::");
    } else {
      expect(step.status).toBe(1);
      expect(step.stdout).toContain(error);
    }
  });
});

describe("SDK check cache", () => {
  /**
   * The reviewed `test:ci` script. `check:sdk` runs in the `--parallel` list after `check:generated`,
   * and no operator after it can skip or detach it.
   */
  const CANONICAL_TEST_CI =
    "bun run check:generated && bun run --parallel typecheck check:sdk test:unit:portable golden:dryrun golden:mutation format:check";

  /**
   * Why the `test:ci` value `script` of the manifest is refused, or undefined for the reviewed
   * script. Every other value is refused, a non-string included, so a trailing `&`, an `|| true`,
   * or a `;` chain cannot skip `check:sdk` unseen.
   */
  const testCiProblem = (script: unknown): string | undefined =>
    script === CANONICAL_TEST_CI
      ? undefined
      : `test:ci is ${JSON.stringify(script)}, not the reviewed ${JSON.stringify(CANONICAL_TEST_CI)}`;

  /** The reviewed `check:sdk` script: one run of the SDK check script, with no argument. */
  const CANONICAL_CHECK_SDK = "bun cli/scripts/sdk-check.ts";

  /**
   * Why the `check:sdk` value `script` of the manifest is refused, or undefined for the reviewed
   * script. Every other value is refused, a non-string included, so a second invocation or an
   * extra argument cannot change what the release gate runs unseen.
   */
  const checkSdkProblem = (script: unknown): string | undefined =>
    script === CANONICAL_CHECK_SDK
      ? undefined
      : `check:sdk is ${JSON.stringify(script)}, not the reviewed ${JSON.stringify(CANONICAL_CHECK_SDK)}`;

  /** The `${{ ... }}` expressions of an SDK check cache key, in order: the lockfile hash is the only file input. */
  const SDK_KEY_EXPRESSIONS = [
    "runner.os",
    "steps.bun.outputs.bun-version",
    "hashFiles('cli/sdk-check/bun.lock')",
  ];
  const EXPRESSION = /\$\{\{(.*?)\}\}/g;

  /**
   * Why the cache key `key` is refused, or undefined when its expressions are exactly
   * `SDK_KEY_EXPRESSIONS`. Text outside an expression is literal key text. An expression that
   * guards, quotes, or extends the lockfile hash is refused, and so is a `${{` that no `}}` closes.
   */
  const cacheKeyProblem = (key: string): string | undefined => {
    if (key.replace(EXPRESSION, "").includes("${{")) {
      return `the cache key ${JSON.stringify(key)} holds an unclosed expression`;
    }
    const expressions = [...key.matchAll(EXPRESSION)].map(([, expression = ""]) =>
      expression.trim(),
    );
    return JSON.stringify(expressions) === JSON.stringify(SDK_KEY_EXPRESSIONS)
      ? undefined
      : `the cache key ${JSON.stringify(key)} has the expressions ${JSON.stringify(expressions)}, not ${JSON.stringify(SDK_KEY_EXPRESSIONS)}`;
  };

  /** One step of a release job, with its `run:` text and its `if:` condition as YAML gives them. */
  interface ReleaseStep {
    readonly job: string;
    readonly step: string;
    readonly run: string | undefined;
    readonly condition: string | undefined;
  }

  /**
   * The SHA-256 of each reviewed `run:` text of `release-cli.yml`, by job and step. A new or changed
   * text, a continued line or a logging step included, fails until review adds its digest here.
   */
  const RELEASE_RUNS: ReadonlyArray<{
    readonly job: string;
    readonly step: string;
    readonly sha256: string;
  }> = [
    {
      job: "resolve",
      step: "Resolve release identity",
      sha256: "519335b0984ddbe4f6e2931e2097f0c05c77157e38db6d782712a483b608f811",
    },
    {
      job: "build",
      step: "Prove the release build inputs are the tag's content",
      sha256: "f550b0d1e55153e2543d3b35016a8de4eacc1d12dd1dcefacc28cdb8b8003369",
    },
    {
      job: "build",
      step: "Validate release version",
      sha256: "287ec6e56d9f67f8ca460433e5f48fe7c274a7dc7a537ec2ff205af60478100f",
    },
    {
      job: "build",
      step: "Full test gate",
      sha256: "9ca488a35dc17c7538992ce94f66856059397a5e28a1c0fd5a30b55d8f02e523",
    },
    {
      job: "build",
      step: "Build, pack, and check the release files",
      sha256: "0d37662a3ec4bd3593733b6e813e683f960db7b9cc9cb45741456521828aecd3",
    },
    {
      job: "build",
      step: "Prove the packed tarball is the tag's content",
      sha256: "f8e37320ba12487060df3ecf3e1bb15ea40ec848f61bf3348cd004da3d29a3de",
    },
    {
      job: "build",
      step: "Build the plugin tarball",
      sha256: "e04dc2e3ff7d272319754c288953bfab3acef64c955f12f19b43b021effd3e09",
    },
    {
      job: "build",
      step: "Clean-room package install smoke",
      sha256: "b1e4871effa2d8ca52d1f0f735e86bd77b67fb179ac326504ad0e8bc573580da",
    },
    {
      job: "github-release",
      step: "Create release and upload only missing assets",
      sha256: "56eb9e85ed656dbafff9ec74b6922be41ac1482ab3908e4f8ff628e3bfbd72c9",
    },
    {
      job: "npm-publish",
      step: "Install pinned npm",
      sha256: "b168d17e67adcbd6c7c9cf9cceb0024cce61ab10829ca957994cc56c04208b7b",
    },
    {
      job: "npm-publish",
      step: "Publish exact version when absent",
      sha256: "4fce29692f4ccf2da3cc4a58c10b0226d5fb409296d71ee5401f4e69d6d762d7",
    },
    {
      job: "npm-publish-plugin",
      step: "Install pinned npm",
      sha256: "b168d17e67adcbd6c7c9cf9cceb0024cce61ab10829ca957994cc56c04208b7b",
    },
    {
      job: "npm-publish-plugin",
      step: "Publish the plugin version when absent",
      sha256: "5ee5177f9bd089af1de4f82a3852921c871f7019b40dcbafd80e449da4a4d0b3",
    },
  ];

  /** The release gate: the one step that may run `test:ci`, its whole text, and no condition. */
  const RELEASE_GATE = { job: "build", step: "Full test gate", run: "bun run test:ci" } as const;

  const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

  /**
   * Every step of every job of the release workflow `doc`; a step without a name is named by its
   * position.
   */
  function releaseSteps(doc: Document): ReleaseStep[] {
    const releaseJobs = doc.get("jobs", true);
    if (!isMap(releaseJobs)) throw new Error("Missing release jobs");
    return releaseJobs.items.flatMap(({ key, value }) => {
      const steps = isMap(value) ? value.get("steps", true) : undefined;
      if (!isSeq(steps)) throw new Error(`Missing steps of the release job ${String(key)}`);
      return steps.items.map((step, index) => {
        if (!isMap(step)) throw new Error(`Step ${String(index)} of ${String(key)} is not a map`);
        const run = step.get("run", true);
        const condition = step.get("if", true);
        return {
          job: String(key),
          step: yamlField(step.get("name", true)) ?? `#${String(index)}`,
          run: yamlField(run),
          condition: yamlField(condition),
        };
      });
    });
  }

  /**
   * Why the release steps `steps` are refused: each `run:` text without a `RELEASE_RUNS` entry of
   * its job and step, named by job, step, and digest; a gate text that does not run in exactly the
   * one step `RELEASE_GATE`; and a condition on that gate step, read from the step that runs the
   * gate text, not from another step of the same name. A step without `run:` passes.
   */
  function releaseStepProblems(steps: ReadonlyArray<ReleaseStep>): string[] {
    const unreviewed = steps.flatMap(({ job, step, run }) => {
      if (run === undefined) return [];
      const digest = sha256(run);
      return RELEASE_RUNS.some(
        (entry) => entry.job === job && entry.step === step && entry.sha256 === digest,
      )
        ? []
        : [`${job}/${step} runs unreviewed text sha256:${digest}`];
    });
    const gates = steps.filter(({ run }) => run === RELEASE_GATE.run);
    const gateStep = `${RELEASE_GATE.job}/${RELEASE_GATE.step}`;
    const [only] = gates;
    if (gates.length !== 1 || only?.job !== RELEASE_GATE.job || only.step !== RELEASE_GATE.step) {
      const names = gates.map(({ job, step }) => `${job}/${step}`).join(", ");
      return [...unreviewed, `${RELEASE_GATE.run} runs in [${names}], not in ${gateStep} alone`];
    }
    return only.condition === undefined
      ? unreviewed
      : [...unreviewed, `${gateStep} runs only if ${JSON.stringify(only.condition)}`];
  }

  /**
   * The release workflow after `edit` changes the steps of its build job, written out as YAML text
   * and parsed again, so a fixture passes the same parser and reader as the real file.
   */
  function editedRelease(edit: (steps: YAMLSeq, doc: Document) => void): Document {
    const doc = load("release-cli.yml");
    const steps = doc.getIn(["jobs", "build", "steps"], true);
    if (!isSeq(steps)) throw new Error("Missing build steps in release-cli.yml");
    edit(steps, doc);
    return parseDocument(doc.toString());
  }

  /**
   * The steps of `job` in `file`, as the text of one field of each step (a missing field gives ""),
   * and the index of the first cache step whose key passes `cacheKeyProblem` (-1 when none does).
   */
  function stepFields(file: string, job: string) {
    const steps = load(file).getIn(["jobs", job, "steps"], true);
    if (!isSeq(steps)) throw new Error(`Missing ${job} steps in ${file}`);
    const field = (path: ReadonlyArray<string>) => steps.items.map((step) => stepField(step, path));
    const uses = field(["uses"]);
    const keys = field(["with", "key"]);
    const sdkCache = uses.findIndex(
      (action, index) =>
        action.startsWith("actions/cache@") && cacheKeyProblem(keys[index] ?? "") === undefined,
    );
    return {
      ids: field(["id"]),
      uses,
      runs: field(["run"]),
      paths: field(["with", "path"]),
      keys,
      restoreKeys: field(["with", "restore-keys"]),
      cacheDirs: field(["env", "BUN_INSTALL_CACHE_DIR"]),
      conditions: field(["if"]),
      sdkCache,
    };
  }

  /** The scripts of the manifest text `text`; a manifest without a `scripts` object throws. */
  function manifestScripts(text: string): ReadonlyMap<string, unknown> {
    const manifest: unknown = JSON.parse(text);
    if (typeof manifest !== "object" || manifest === null || !("scripts" in manifest)) {
      throw new Error("package.json has no scripts");
    }
    const { scripts } = manifest;
    if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
      throw new Error("the scripts of package.json are not an object");
    }
    return new Map(Object.entries(scripts));
  }
  const manifestText = readFileSync(join(checkout, "package.json"), "utf8");
  const scripts = manifestScripts(manifestText);

  it.each([
    { label: "canonical passes", manifest: manifestText, refused: undefined },
    ...[
      { label: "trailing & fails", script: `${CANONICAL_TEST_CI} &` },
      { label: "ending in or true fails", script: `${CANONICAL_TEST_CI} || true` },
      { label: "; chain fails", script: CANONICAL_TEST_CI.replace(" && ", "; ") },
      { label: "as a one-element array fails", script: [CANONICAL_TEST_CI] },
    ].map(({ label, script }) => ({
      label,
      manifest: JSON.stringify({ scripts: { "test:ci": script } }),
      refused: script,
    })),
  ])("test:ci script $label", ({ manifest, refused }) => {
    expect(testCiProblem(manifestScripts(manifest).get("test:ci"))).toBe(
      refused === undefined
        ? undefined
        : `test:ci is ${JSON.stringify(refused)}, not the reviewed ${JSON.stringify(CANONICAL_TEST_CI)}`,
    );
  });

  // The reviewed value passes in the release workflow case, which reads the checkout manifest.
  it.each([
    {
      label: "second invocation fails",
      script: `${CANONICAL_CHECK_SDK} && ${CANONICAL_CHECK_SDK}`,
    },
    { label: "extra argument fails", script: `${CANONICAL_CHECK_SDK} --skip` },
    { label: "as a one-element array fails", script: [CANONICAL_CHECK_SDK] },
  ])("check:sdk script $label", ({ script }) => {
    const manifest = JSON.stringify({ scripts: { "check:sdk": script } });
    expect(checkSdkProblem(manifestScripts(manifest).get("check:sdk"))).toBe(
      `check:sdk is ${JSON.stringify(script)}, not the reviewed ${JSON.stringify(CANONICAL_CHECK_SDK)}`,
    );
  });

  const release = stepFields("release-cli.yml", "build");
  it.each([
    {
      label: "of main passes",
      key: "${{ runner.os }}-bun-${{ steps.bun.outputs.bun-version }}-sdk-${{ hashFiles('cli/sdk-check/bun.lock') }}",
      expressions: undefined,
    },
    {
      label: "behind false && fails",
      key: "${{ runner.os }}-bun-${{ steps.bun.outputs.bun-version }}-sdk-${{ false && hashFiles('cli/sdk-check/bun.lock') }}",
      expressions: [
        "runner.os",
        "steps.bun.outputs.bun-version",
        "false && hashFiles('cli/sdk-check/bun.lock')",
      ],
    },
    {
      label: "in a quoted string fails",
      key: "${{ runner.os }}-bun-${{ steps.bun.outputs.bun-version }}-sdk-${{ 'hashFiles(cli/sdk-check/bun.lock)' }}",
      expressions: [
        "runner.os",
        "steps.bun.outputs.bun-version",
        "'hashFiles(cli/sdk-check/bun.lock)'",
      ],
    },
    {
      label: "with a second lockfile fails",
      key: "${{ runner.os }}-bun-${{ steps.bun.outputs.bun-version }}-sdk-${{ hashFiles('cli/sdk-check/bun.lock', 'bun.lock') }}",
      expressions: [
        "runner.os",
        "steps.bun.outputs.bun-version",
        "hashFiles('cli/sdk-check/bun.lock', 'bun.lock')",
      ],
    },
    {
      label: "with a literal Bun version fails",
      key: "${{ runner.os }}-bun-1.4.5-sdk-${{ hashFiles('cli/sdk-check/bun.lock') }}",
      expressions: ["runner.os", "hashFiles('cli/sdk-check/bun.lock')"],
    },
  ])("cache key $label", ({ key, expressions }) => {
    expect(cacheKeyProblem(key)).toBe(
      expressions === undefined
        ? undefined
        : `the cache key ${JSON.stringify(key)} has the expressions ${JSON.stringify(expressions)}, not ${JSON.stringify(SDK_KEY_EXPRESSIONS)}`,
    );
  });

  it.each([
    { label: "of main pass", edit: () => undefined, problems: [] },
    ...[
      { label: "with a command prefix fail", run: 'command bun run test:"ci"' },
      { label: "with a backslash-newline fail", run: "bun run test:\\\nci" },
      { label: "with a logging step fail", run: "echo test:ci" },
    ].map(({ label, run }) => ({
      label,
      edit: (steps: YAMLSeq, doc: Document) =>
        steps.add(doc.createNode({ name: "Added step", run })),
      problems: [`build/Added step runs unreviewed text sha256:${sha256(run)}`],
    })),
    {
      label: "with a second gate fail",
      edit: (steps: YAMLSeq, doc: Document) =>
        steps.add(doc.createNode({ name: RELEASE_GATE.step, run: RELEASE_GATE.run })),
      problems: [
        "bun run test:ci runs in [build/Full test gate, build/Full test gate], not in build/Full test gate alone",
      ],
    },
    {
      // An earlier action step takes the gate's name: only the gate's own condition counts.
      label: "with a namesake and a skipped gate fail",
      edit: (steps: YAMLSeq, doc: Document) => {
        const index = steps.items.findIndex(
          (step) => isMap(step) && step.get("run") === RELEASE_GATE.run,
        );
        const gateStep = steps.items[index];
        if (!isMap(gateStep)) throw new Error("Missing the release gate step");
        gateStep.set("if", false);
        steps.items.splice(
          index,
          0,
          doc.createNode({ name: RELEASE_GATE.step, uses: "actions/checkout@v7" }),
        );
      },
      problems: ['build/Full test gate runs only if "false"'],
    },
  ])("release steps $label", ({ edit, problems }) => {
    expect(releaseStepProblems(releaseSteps(editedRelease(edit)))).toEqual(problems);
  });

  it("runs check:sdk once in the Full CI Linux job, in its own step, with no SDK cache", () => {
    const { runs, paths, cacheDirs, conditions, sdkCache } = stepFields("parity.yml", "portable");
    expect(String(ci.getIn(["jobs", "portable", "runs-on"]))).toMatch(/^ubuntu-/);
    expect(sdkCache, "check:sdk installs from its own new cache").toBe(-1);
    expect(paths.filter((path) => path.includes("sdk-check"))).toEqual([]);
    const checks = runs.flatMap((run, index) => (/\bcheck:sdk\b/.test(run) ? [index] : []));
    expect(checks, "check:sdk must run in one step of the Linux job").toHaveLength(1);
    const step = checks[0] ?? -1;
    expect(runs[step]?.trim(), "check:sdk must not share the parallel list").toBe(
      "bun run check:sdk",
    );
    expect(cacheDirs[step]).toBe("");
    expect(conditions[step], "the SDK step must not be skipped").toBe("");
  });

  it("runs the SDK check of the release job once, inside test:ci, with no dead SDK pre-install", () => {
    // Every release text is reviewed, and only the gate step runs test:ci, with no condition.
    expect(releaseStepProblems(releaseSteps(load("release-cli.yml")))).toEqual([]);
    const { runs, paths, sdkCache } = release;
    expect(sdkCache, "check:sdk installs from its own new cache").toBe(-1);
    expect(paths.filter((path) => path.includes("sdk-check"))).toEqual([]);
    expect(
      runs.findIndex((run) => /^bun install --frozen-lockfile --cwd cli\/sdk-check$/m.test(run)),
    ).toBe(-1);
    expect(testCiProblem(scripts.get("test:ci"))).toBeUndefined();
    expect(checkSdkProblem(scripts.get("check:sdk"))).toBeUndefined();
  });
});

describe("docks-kit-omp release", () => {
  const release = load("release-cli.yml");
  const PLUGIN_JOB = "npm-publish-plugin";
  const VERSION = "9.8.7";
  const VERSION_EXPRESSION = "${{ needs.resolve.outputs.release_version }}";
  function jobSteps(
    job: string,
  ): ReadonlyArray<{ name: string; run: string; uses: string; path: string }> {
    const steps = release.getIn(["jobs", job, "steps"], true);
    if (!isSeq(steps)) throw new Error(`Missing ${job} steps in release-cli.yml`);
    return steps.items.map((step) => ({
      name: stepField(step, ["name"]),
      run: stepField(step, ["run"]),
      uses: stepField(step, ["uses"]),
      path: stepField(step, ["with", "path"]),
    }));
  }

  function uploadPaths(): ReadonlyArray<string> {
    const upload = jobSteps("build").find(({ uses }) =>
      uses.startsWith("actions/upload-artifact@"),
    );
    if (upload === undefined) throw new Error("Missing the release artifact upload");
    return upload.path
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }

  function pluginArtifactPath(version: string): string {
    const uploaded = uploadPaths().find((path) => path.includes("docks-kit-omp-"));
    if (uploaded === undefined)
      throw new Error("The release artifact holds no docks-kit-omp tarball");
    return uploaded.replace(/^cli\/dist\//, "").replace(VERSION_EXPRESSION, version);
  }

  function runStep(run: string, cwd: string, env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
    const step = spawnSync("bash", ["--norc", "--noprofile", "-e", "-c", run], {
      cwd,
      encoding: "utf8",
      env: gitEnv({ BASH_ENV: undefined, ENV: undefined, ...env }),
    });
    if (step.error) throw step.error;
    return step;
  }

  const git = (cwd: string, ...args: ReadonlyArray<string>): string => runGit(cwd, args);

  it("runs the docks-kit-omp publish after the CLI publish with only an OIDC token", () => {
    const needs = release.getIn(["jobs", PLUGIN_JOB, "needs"], true);
    const names = isSeq(needs) ? needs.items.map(String) : [String(needs)];
    expect(names).toEqual(expect.arrayContaining(["resolve", "npm-publish"]));
    const permissions = release.getIn(["jobs", PLUGIN_JOB, "permissions"], true);
    if (!isMap(permissions)) throw new Error(`Missing the permissions of ${PLUGIN_JOB}`);
    expect(
      Object.fromEntries(permissions.items.map(({ key, value }) => [String(key), String(value)])),
    ).toEqual({ "id-token": "write" });
    expect(Number(release.getIn(["jobs", PLUGIN_JOB, "timeout-minutes"]))).toBeGreaterThan(0);
  });

  it("uploads the docks-kit-omp tarball that the build job packs after the CLI release files", () => {
    const steps = jobSteps("build");
    const cliBuild = steps.findIndex(({ run }) =>
      /^bash cli\/scripts\/release-build\.sh\b/m.test(run),
    );
    const pack = steps.findIndex(({ run }) => /^bun cli\/scripts\/pack-plugin\.ts\b/m.test(run));
    const upload = steps.findIndex(({ uses }) => uses.startsWith("actions/upload-artifact@"));
    expect(cliBuild, "no step builds the CLI release files").toBeGreaterThanOrEqual(0);
    expect(pack, "the plugin tarball must be packed after the CLI release files").toBeGreaterThan(
      cliBuild,
    );
    expect(upload, "the upload must follow the plugin pack").toBeGreaterThan(pack);
    const paths = uploadPaths();
    expect(paths.filter((path) => !path.startsWith("cli/dist/"))).toEqual([]);
    expect(
      paths.filter((path) => path.endsWith(`/docks-kit-omp-${VERSION_EXPRESSION}.tgz`)),
    ).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32").each([
    {
      label: "skips with a first_publish notice when npm has no docks-kit-omp package",
      npmPackage: "E404",
      npmVersion: "E404",
      status: 0,
      notice: true,
      published: false,
    },
    {
      label: "publishes the docks-kit-omp tarball when npm lacks the version",
      npmPackage: "present",
      npmVersion: "E404",
      status: 0,
      notice: false,
      published: true,
    },
    {
      label: "skips when npm already has the docks-kit-omp version",
      npmPackage: "present",
      npmVersion: "present",
      status: 0,
      notice: false,
      published: false,
    },
    {
      label: "fails on a registry error for the docks-kit-omp package",
      npmPackage: "ETIMEDOUT",
      npmVersion: "E404",
      status: 1,
      notice: false,
      published: false,
    },
    {
      label: "fails on a registry error for the docks-kit-omp version",
      npmPackage: "present",
      npmVersion: "ETIMEDOUT",
      status: 1,
      notice: false,
      published: false,
    },
  ])("$label", ({ npmPackage, npmVersion, status, notice, published }) => {
    const publishStep = jobSteps(PLUGIN_JOB).find(({ run }) => /\bnpm publish\b/.test(run));
    if (publishStep === undefined) throw new Error(`Missing the publish step of ${PLUGIN_JOB}`);
    const dir = tempDir("ci-plugin-publish-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const tarball = join("release-dist", pluginArtifactPath(VERSION));
    mkdirSync(join(dir, tarball, ".."), { recursive: true });
    writeFileSync(join(dir, tarball), "");
    writeFileSync(join(dir, "release-dist", `docks-kit-${VERSION}.tgz`), "");
    writeFileSync(join(dir, "release-dist", "docks-kit.js.map"), "");
    writeFileSync(
      join(bin, "npm"),
      [
        "#!/bin/sh",
        'printf "%s\\n" "$*" >> "$NPM_CALLS"',
        '[ "$1" = view ] || exit 0',
        'case "$2" in',
        '  docks-kit-omp) answer="$NPM_PACKAGE"; shown="$2" ;;',
        '  docks-kit-omp@*) answer="$NPM_VERSION"; shown="${2#*@}" ;;',
        "  *) answer=E404 ;;",
        "esac",
        '[ "$answer" = present ] && { echo "$shown"; exit 0; }',
        'echo "npm error code $answer" >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const calls = join(dir, "npm-calls");
    writeFileSync(calls, "");
    const step = runStep(publishStep.run, dir, {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      NPM_CALLS: calls,
      NPM_PACKAGE: npmPackage,
      NPM_VERSION: npmVersion,
      RELEASE_VERSION: VERSION,
    });
    expect(step.status, step.stderr).toBe(status);
    const publishes = readFileSync(calls, "utf8")
      .split("\n")
      .filter((call) => call.startsWith("publish"));
    expect(publishes).toEqual(
      published ? [`publish ./${tarball} --provenance --access public`] : [],
    );
    if (notice) {
      expect(step.stdout).toMatch(/^::notice::.*\bfirst_publish\b/m);
    } else {
      expect(step.stdout).not.toContain("::notice::");
    }
  });

  it.skipIf(process.platform === "win32").each([
    { label: "passes when the docks-kit-omp inputs match the tag", changed: undefined },
    {
      label: "refuses a docks-kit-omp plugin tree that differs from the tag",
      changed: "SoT/.omp/plugin/skills/demo/SKILL.md",
    },
    {
      label: "refuses a docks-kit-omp pack script that differs from the tag",
      changed: "cli/scripts/pack-plugin.ts",
    },
    {
      label: "refuses a Bun pin of SoT/toolchain.json that differs from the tag",
      changed: "SoT/toolchain.json",
    },
    {
      label: "refuses a package.json that differs from the tag",
      changed: "package.json",
    },
    {
      label: "refuses a cli/scripts/bundleLicenses.ts that differs from the tag",
      changed: "cli/scripts/bundleLicenses.ts",
    },
    {
      label: "refuses a cli/src/omp/ompRemovals.ts that differs from the tag",
      changed: "cli/src/omp/ompRemovals.ts",
    },
    {
      label: "refuses a cli/src/omp/ompYaml.ts that differs from the tag",
      changed: "cli/src/omp/ompYaml.ts",
    },
    {
      label: "refuses a cli/src/payload.ts that differs from the tag",
      changed: "cli/src/payload.ts",
    },
    {
      label: "refuses a cli/src/runtime/errorText.ts that differs from the tag",
      changed: "cli/src/runtime/errorText.ts",
    },
    {
      label: "refuses a cli/src/runtime/jq.ts that differs from the tag",
      changed: "cli/src/runtime/jq.ts",
    },
    {
      label: "refuses a cli/src/runtime/sharedTypes.d.ts that differs from the tag",
      changed: "cli/src/runtime/sharedTypes.d.ts",
    },
  ])("build inputs proof $label", ({ changed }) => {
    const proof = jobSteps("build").find(
      ({ name }) => name === "Prove the release build inputs are the tag's content",
    );
    if (proof === undefined) throw new Error("Missing the release build inputs proof");
    const dir = tempDir("ci-plugin-inputs-");
    const tag = `cli-v${VERSION}`;
    const files = [
      "SoT/.omp/plugin/skills/demo/SKILL.md",
      "cli/scripts/pack-plugin.ts",
      "SoT/toolchain.json",
      "package.json",
      "cli/scripts/bundleLicenses.ts",
      "cli/src/omp/ompRemovals.ts",
      "cli/src/omp/ompYaml.ts",
      "cli/src/payload.ts",
      "cli/src/runtime/errorText.ts",
      "cli/src/runtime/jq.ts",
      "cli/src/runtime/sharedTypes.d.ts",
    ];
    for (const file of files) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), "tagged\n");
    }
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "tagged");
    git(dir, "tag", tag);
    if (changed !== undefined) {
      writeFileSync(join(dir, changed), "branch\n");
      git(dir, "commit", "-q", "-am", "branch");
    }
    git(dir, "remote", "add", "origin", dir);
    const step = runStep(proof.run, dir, { RELEASE_TAG: tag });
    if (changed === undefined) {
      expect(step.status, step.stdout + step.stderr).toBe(0);
    } else {
      expect(step.status).toBe(1);
      expect(step.stdout).toContain(`::error::release build inputs differ from ${tag}`);
      expect(step.stdout).toContain(changed);
    }
  });

  const BUNDLE = "cli/dist/docks-kit.js";
  const PACKED_FILES = ["package.json", "LICENSE", "README.md", "THIRD_PARTY_NOTICES.md"];

  it.skipIf(process.platform !== "linux").each([
    { label: "passes a package that holds the bundle as its only file under cli/", status: 0 },
    {
      label: "refuses a packed file that differs from the tag",
      change: { file: "README.md", text: "branch\n" },
      status: 1,
      error: "::error::tarball bytes differ from",
    },
    {
      label: "refuses a packed file that the tag does not hold",
      change: { file: "cli/dist/stray.js", text: "stray\n" },
      status: 1,
      error: "::error::a packed file does not exist at",
    },
    {
      label: "refuses a bundle that differs from the build of the tag",
      change: { file: BUNDLE, text: "other bundle\n" },
      status: 1,
      error: `::error::packed ${BUNDLE} differs from the bundle built at`,
    },
  ])("tarball proof $label", ({ change, status, error }) => {
    const tag = `cli-v${VERSION}`;
    const dir = tempDir("ci-tarball-proof-");
    const repo = join(dir, "repo");
    const bin = join(dir, "bin");
    const packed = join(dir, "packed", "package");
    const put = (root: string, file: string, text: string): void => {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), text);
    };
    const manifest = JSON.stringify({ files: [BUNDLE, "README.md", "THIRD_PARTY_NOTICES.md"] });
    for (const root of [repo, packed]) {
      put(root, "package.json", manifest);
      for (const file of PACKED_FILES.slice(1)) put(root, file, `tagged ${file}\n`);
    }
    put(packed, BUNDLE, "bundle\n");
    if (change !== undefined) put(packed, change.file, change.text);
    put(repo, ".gitignore", "cli/dist/\n");
    put(repo, "cli/scripts/build-bundle.ts", "");
    put(
      repo,
      "cli/scripts/tarball-proof.sh",
      readFileSync(join(checkout, "cli/scripts/tarball-proof.sh"), "utf8"),
    );
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "tagged");
    git(repo, "tag", tag);
    mkdirSync(bin);
    writeFileSync(
      join(bin, "bun"),
      [
        "#!/bin/sh",
        'case "$1" in',
        `  -p) printf '%s\\n' package.json LICENSE LICENCE ${BUNDLE} README.md THIRD_PARTY_NOTICES.md ;;`,
        "  install) ;;",
        `  cli/scripts/build-bundle.ts) mkdir -p cli/dist && printf 'bundle\\n' > ${BUNDLE} ;;`,
        '  *) echo "unexpected bun call: $*" >&2; exit 64 ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const tarball = join(dir, "with space.tgz");
    const packing = spawnSync("tar", ["-czf", tarball, "-C", join(dir, "packed"), "package"], {
      encoding: "utf8",
    });
    expect(packing.status, packing.stderr).toBe(0);
    const step = runStep('bash cli/scripts/tarball-proof.sh "$RELEASE_TAG" "$TARBALL"', repo, {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      RELEASE_TAG: tag,
      TARBALL: tarball,
      TMPDIR: dir,
      RUNNER_TEMP: undefined,
    });
    if (error === undefined) {
      expect(step.status, step.stdout + step.stderr).toBe(status);
      expect(step.stdout).toContain(
        `content of every packed file matches ${tag}: 5 files, ${BUNDLE} rebuilt from the tag`,
      );
    } else {
      expect(step.status, step.stdout + step.stderr).toBe(status);
      expect(step.stdout).toContain(error);
    }
  });
});
