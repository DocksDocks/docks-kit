import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { isObject, parseJson } from "../../src/engine-native/jq";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { REPO_DIR } from "../lib/goldenResources";
import {
  CASE_TIMEOUT_MS,
  createQualifyFixture,
  replaceOnce,
  SCRIPT,
  WINDOWS,
} from "../lib/ompQualify";

const { prepareFolders, stubOmp, checkoutCopy } = createQualifyFixture();

function readReportChecks(reportPath: string): Record<string, Record<string, unknown>> {
  const parsed = parseJson(readFileSync(reportPath, "utf8"));
  if (parsed === undefined || !isObject(parsed)) {
    throw new Error(`missing checks object in ${reportPath}`);
  }
  const checks = parsed["checks"];
  if (checks === undefined || !isObject(checks)) {
    throw new Error(`missing checks object in ${reportPath}`);
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(checks)) {
    if (!isObject(value)) throw new Error(`non-object check entry ${key}`);
    out[key] = value;
  }
  return out;
}
let root: string;
let home: string;
let temporary: string;

beforeAll(() => {
  ({ root, home, temporary } = prepareFolders());
});

describe.skipIf(WINDOWS)(
  "omp-qualify read-only batch outcome retention",
  { timeout: CASE_TIMEOUT_MS },
  () => {
    it("preserves completed mismatch and pass outcomes and marks only unfinished checks invalid on interrupt cutoff", async () => {
      const configDone = join(root, "config.done");
      const rulesDone = join(root, "rules.done");
      const discoveryStarted = join(root, "discovery.started");
      const reportPath = join(root, "interrupt-report.json");
      let source = readFileSync(SCRIPT, "utf8");
      source = replaceOnce(
        source,
        "const ACTIVE_WAIT_MS = 60_000;",
        () => "const ACTIVE_WAIT_MS = 250;",
      );
      source = replaceOnce(
        source,
        `const RUNNERS: Readonly<Record<(typeof CHECKS)[number], () => Promise<CheckOutcome>>> = {
  config: configCheck,
  rules: rulesCheck,
  discovery: discoveryCheck,
  smoke: smokeCheck,
};`,
        () => `const RUNNERS: Readonly<Record<(typeof CHECKS)[number], () => Promise<CheckOutcome>>> = {
  config: async () => {
    writeFileSync(${JSON.stringify(configDone)}, "done");
    return { result: "mismatch", counts: { mismatches: 1 }, details: { marker: "config-mismatch" } };
  },
  rules: async () => {
    writeFileSync(${JSON.stringify(rulesDone)}, "done");
    return { result: "pass", counts: { cases: 4 } };
  },
  discovery: async () => {
    writeFileSync(${JSON.stringify(discoveryStarted)}, "started");
    return new Promise<CheckOutcome>(() => {
      setInterval(() => {}, 1_000);
    });
  },
  smoke: smokeCheck,
};`,
      );
      const copy = checkoutCopy({ "cli/scripts/omp-qualify.ts": source });
      const stub = stubOmp({});
      const child = spawn(
        BUN_RUNTIME,
        [
          join(copy, "cli/scripts/omp-qualify.ts"),
          "--omp",
          stub,
          "--omp-version",
          "9.9.9",
          "--checks",
          "config,rules,discovery",
          "--report",
          reportPath,
        ],
        {
          cwd: REPO_DIR,
          env: { ...process.env, HOME: home, TMPDIR: temporary },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
      const deadline = Date.now() + 15_000;
      while (!(existsSync(configDone) && existsSync(rulesDone) && existsSync(discoveryStarted))) {
        if (Date.now() > deadline) {
          throw new Error(`read-only batch did not reach ready markers: ${stderr}`);
        }
        await new Promise((done) => setTimeout(done, 25));
      }
      child.kill("SIGINT");
      const code = await closed;
      expect(code, stderr).toBe(130);
      const checks = readReportChecks(reportPath);
      expect(Object.keys(checks)).toEqual(["version", "config", "rules", "discovery"]);
      expect(checks["version"]?.["result"]).toBe("pass");
      expect(checks["config"]?.["result"]).toBe("mismatch");
      expect(checks["rules"]?.["result"]).toBe("pass");
      expect(checks["discovery"]?.["result"]).toBe("invalid");
      expect(checks["discovery"]?.["reason"]).toBe("the check did not end after the interruption");
    });

    it("preserves sibling outcomes in original order when one check rejects", async () => {
      const reportPath = join(root, "reject-report.json");
      let source = readFileSync(SCRIPT, "utf8");
      source = replaceOnce(
        source,
        `const RUNNERS: Readonly<Record<(typeof CHECKS)[number], () => Promise<CheckOutcome>>> = {
  config: configCheck,
  rules: rulesCheck,
  discovery: discoveryCheck,
  smoke: smokeCheck,
};`,
        () => `const RUNNERS: Readonly<Record<(typeof CHECKS)[number], () => Promise<CheckOutcome>>> = {
  config: async () => ({ result: "mismatch", counts: { mismatches: 2 } }),
  rules: async () => {
    throw new Error("simulated runner failure");
  },
  discovery: async () => ({ result: "pass", counts: { skills: 3 } }),
  smoke: smokeCheck,
};`,
      );
      const copy = checkoutCopy({ "cli/scripts/omp-qualify.ts": source });
      const stub = stubOmp({});
      const child = spawn(
        BUN_RUNTIME,
        [
          join(copy, "cli/scripts/omp-qualify.ts"),
          "--omp",
          stub,
          "--omp-version",
          "9.9.9",
          "--checks",
          "config,rules,discovery",
          "--report",
          reportPath,
        ],
        {
          cwd: REPO_DIR,
          env: { ...process.env, HOME: home, TMPDIR: temporary },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const code = await new Promise<number | null>((done) =>
        child.on("close", (exitCode) => done(exitCode)),
      );
      expect(code, stderr).toBe(1);
      const summary = stdout
        .split("\n")
        .filter((line) => /^(PASS|MISMATCH|INVALID|UNAVAILABLE) /.test(line));
      expect(summary).toEqual([
        "PASS version",
        "MISMATCH config mismatches=2",
        "INVALID rules",
        "PASS discovery skills=3",
      ]);
      const checks = readReportChecks(reportPath);
      expect(Object.keys(checks)).toEqual(["version", "config", "rules", "discovery"]);
      expect(checks["config"]?.["result"]).toBe("mismatch");
      expect(checks["rules"]?.["result"]).toBe("invalid");
      expect(checks["rules"]?.["reason"]).toEqual(
        expect.stringContaining("simulated runner failure"),
      );
      expect(checks["discovery"]?.["result"]).toBe("pass");
    });
  },
);
