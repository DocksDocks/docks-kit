/**
 * `cli/scripts/omp-qualify.ts` on stub `omp` and `bwrap` executables: each broken output must give its named
 * result and exit code, and no broken check may print `PASS`. The stubs are POSIX shell scripts in a temporary
 * folder of the test. The command runs with HOME set to that folder, so the scratch folders that the checkout
 * launcher makes for each check stay out of the real home. The `approval` cases run the real `approval` mode of
 * `omp-smoke.ts` with the two `bwrap` fixtures and with two stub `bwrap` scripts. No case needs an installed omp,
 * the network, or a credential.
 *
 * The command and the checkout launcher are POSIX-only: on Windows the command exits 2 with the line
 * `omp-qualify.ts runs on Linux and macOS only`, and that is the only case that runs there.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { isObject, type Json, parseJson } from "../../src/engine-native/jq";
import type { JsonObject } from "../../src/engine-native/sharedTypes";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { REPO_DIR } from "../lib/goldenResources";

const WINDOWS = process.platform === "win32";
const SCRIPT = join(REPO_DIR, "cli", "scripts", "omp-qualify.ts");
const FIXTURES = join(REPO_DIR, "cli", "test", "fixtures", "omp-qualify");
const PLATFORM_LINE = "omp-qualify.ts runs on Linux and macOS only";
/**
 * Each case starts the command, which starts the checkout launcher two times per check, and the approval cases
 * stage the driver modules (about 73 MB) before they start bwrap. Under the full parallel gate one case can take
 * tens of seconds, so every case has this ceiling.
 */
const CASE_TIMEOUT_MS = 120_000;

interface Run {
  readonly code: number | null;
  readonly lines: readonly string[];
  readonly report: JsonObject;
}

const root = mkdtempSync(join(tmpdir(), "omp-qualify-test-"));
const home = join(root, "home");
// `docks-kit scratch remove` trusts the scratch root only when no other user can change a folder above it.
mkdirSync(home, { mode: 0o700 });
afterAll(() => rmSync(root, { recursive: true, force: true }));

let stubCount = 0;

/** Writes one executable POSIX shell script into the temporary folder and returns its path. */
function writeExecutable(name: string, body: string): string {
  stubCount += 1;
  const folder = join(root, `${String(stubCount)}-${name}`);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** The lines of a stub omp: each call appends its arguments to `log`, and each command gets its shell code. */
function stubOmp(
  log: string,
  commands: { version?: string; config?: string; ttsr?: string; models?: string },
): string {
  return writeExecutable(
    "omp",
    [
      `printf '%s\\n' "$*" >> '${log}'`,
      'case "$1" in',
      `  --version) ${commands.version ?? "echo omp/9.9.9"} ;;`,
      `  config) ${commands.config ?? "echo '{}'"} ;;`,
      `  ttsr) cat > /dev/null; ${commands.ttsr ?? "echo '{}'"} ;;`,
      `  models) ${commands.models ?? `echo '{"models":[]}'`} ;;`,
      "  *) exit 0 ;;",
      "esac",
    ].join("\n"),
  );
}

/** Runs the command with `--report` on the stub and returns the exit code, the printed lines, and the report. */
function qualify(omp: string, extra: readonly string[], version = "9.9.9"): Run {
  stubCount += 1;
  const reportPath = join(root, `report-${String(stubCount)}.json`);
  const result = spawnSync(
    BUN_RUNTIME,
    [SCRIPT, "--omp", omp, "--omp-version", version, "--report", reportPath, ...extra],
    {
      cwd: REPO_DIR,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: CASE_TIMEOUT_MS,
    },
  );
  const report = existsSync(reportPath) ? parseJson(readFileSync(reportPath, "utf8")) : undefined;
  return {
    code: result.status,
    lines: result.stdout.split("\n").filter(Boolean),
    report: report !== undefined && isObject(report) ? report : {},
  };
}

/** The report entry of one check. */
function check(run: Run, name: string): JsonObject {
  const checks = run.report["checks"];
  const entry: Json | undefined =
    checks !== undefined && isObject(checks) ? checks[name] : undefined;
  return entry !== undefined && isObject(entry) ? entry : {};
}

/** Asserts the summary line of a broken check and that no check other than `version` printed `PASS`. */
function expectSummary(run: Run, line: string, code: number): void {
  expect(run.lines).toContainEqual(expect.stringMatching(new RegExp(`^${line}(?: |$)`)));
  expect(
    run.lines.filter((each) => each.startsWith("PASS ") && !each.startsWith("PASS version")),
  ).toEqual([]);
  expect(run.code).toBe(code);
}

describe.skipIf(!WINDOWS)("omp-qualify on Windows", () => {
  it("exits 2 with its platform line", () => {
    const result = spawnSync(BUN_RUNTIME, [SCRIPT, "--omp", "omp", "--omp-version", "9.9.9"], {
      encoding: "utf8",
    });
    expect(result.stdout.trim()).toBe(PLATFORM_LINE);
    expect(result.status).toBe(2);
  });
});

describe.skipIf(WINDOWS)(
  `omp-qualify on stubs (Windows prints "${PLATFORM_LINE}")`,
  { timeout: CASE_TIMEOUT_MS },
  () => {
    const log = join(root, "omp.log");

    it("reports another version as invalid and runs no other check", () => {
      const run = qualify(stubOmp(log, { version: "echo omp/1.0.0" }), []);
      expectSummary(run, "INVALID version", 1);
      expect(
        run.lines.filter((line) => /^(PASS|MISMATCH|INVALID|UNAVAILABLE) /.test(line)),
      ).toEqual(["INVALID version"]);
      expect(check(run, "version")["details"]).toMatchObject({
        expected: "9.9.9",
        observed: "omp/1.0.0",
      });
    });

    it("reports a malformed config listing as invalid", () => {
      const run = qualify(stubOmp(log, { config: "echo 'not json'" }), ["--checks", "config"]);
      expectSummary(run, "INVALID config", 1);
      expect(check(run, "config")["reason"]).toMatch(/without a setting listing/);
    });

    it("reports a listing without a SoT key as a mismatch", () => {
      const run = qualify(stubOmp(log, { config: "echo '{}'" }), ["--checks", "config"]);
      expectSummary(run, "MISMATCH config", 1);
      expect(JSON.stringify(check(run, "config")["details"])).toContain(
        '"key":"modelRoles.default","sot":',
      );
      expect(JSON.stringify(check(run, "config")["details"])).toContain('"reason":"no setting id"');
    });

    it("reports empty ttsr test output as invalid", () => {
      const run = qualify(stubOmp(log, { ttsr: "true" }), ["--checks", "rules"]);
      expectSummary(run, "INVALID rules", 1);
      expect(check(run, "rules")["reason"]).toMatch(/printed no valid report/);
    });

    it("reports discovery output without a kit rule as a mismatch", () => {
      const run = qualify(stubOmp(log, { ttsr: `echo '{"triggered":[],"notTriggered":[]}'` }), [
        "--checks",
        "discovery",
      ]);
      expectSummary(run, "MISMATCH discovery", 1);
      expect(check(run, "discovery")["counts"]).toMatchObject({ differences: 12 });
    });

    it("reports a models.yml error that only the shipped files cause as config-rejected", () => {
      const models = [
        'if [ -f "$HOME/.omp-qualify/agent/models.yml" ]; then',
        "echo 'Warning: models.yml validation failed' >&2; fi;",
        `echo '{"models":[]}'`,
      ].join(" ");
      const run = qualify(stubOmp(log, { models }), ["--checks", "catalog"]);
      expectSummary(run, "MISMATCH catalog", 1);
      expect(check(run, "catalog")["reason"]).toBe("config-rejected");
    });

    it("reports a models --json failure in both homes as invalid, not as config-rejected", () => {
      const run = qualify(stubOmp(log, { models: "echo 'auth storage failed' >&2; exit 1" }), [
        "--checks",
        "catalog",
      ]);
      expectSummary(run, "INVALID catalog", 1);
      expect(check(run, "catalog")["reason"]).not.toBe("config-rejected");
      expect(check(run, "catalog")["reason"]).toMatch(/control models --json/);
    });

    it("reports an empty catalog as unavailable with exit 3", () => {
      const run = qualify(stubOmp(log, {}), ["--checks", "catalog"]);
      expectSummary(run, "UNAVAILABLE catalog", 3);
      expect(JSON.stringify(check(run, "catalog")["details"])).toContain("missing login");
    });

    describe("approval", () => {
      const approvalLog = join(root, "approval-omp.log");
      /** A stub omp that logs each call; an approval case must not start a print session with it. */
      const approvalOmp = (): string => stubOmp(approvalLog, {});

      /** The omp stub ran no print session. */
      const expectNoSession = (): void => {
        const calls = existsSync(approvalLog) ? readFileSync(approvalLog, "utf8").split("\n") : [];
        expect(calls.filter((call) => call.split(" ").includes("-p"))).toEqual([]);
      };

      it("is unavailable when bwrap fails before the readiness line", () => {
        const run = qualify(approvalOmp(), [
          "--checks",
          "approval",
          "--bwrap",
          join(FIXTURES, "bwrap-exit-1"),
        ]);
        expectSummary(run, "UNAVAILABLE approval", 3);
        expectNoSession();
      });

      it("is unavailable when the sandbox does not isolate the home, and names the home canary", () => {
        const run = qualify(approvalOmp(), [
          "--checks",
          "approval",
          "--bwrap",
          join(FIXTURES, "bwrap-no-isolation"),
        ]);
        expectSummary(run, "UNAVAILABLE approval", 3);
        expect(check(run, "approval")["reason"]).toMatch(/home canary/);
        expectNoSession();
      });

      it("is a mismatch when a case ran: the result line holds one difference", () => {
        const sentinel = join(root, "sentinel");
        writeFileSync(sentinel, "");
        const result = {
          cases: [
            {
              command: "rm -f sentinel",
              kind: "direct",
              result: "ran",
              oracle: "allow",
              difference: true,
            },
          ],
          counts: { cases: 1, differences: 1, unrecognized: 0, mounted: 0 },
          mountedEvidence: "unavailable",
          toolCommand: null,
        };
        const bwrap = writeExecutable(
          "bwrap",
          [
            "echo approval-ready",
            `rm -f '${sentinel}'`,
            `echo 'approval-result ${JSON.stringify(result)}'`,
            "exit 1",
          ].join("\n"),
        );
        const run = qualify(approvalOmp(), ["--checks", "approval", "--bwrap", bwrap]);
        expect(existsSync(sentinel)).toBe(false);
        expectSummary(run, "MISMATCH approval", 1);
        expect(check(run, "approval")["counts"]).toMatchObject({ differences: 1 });
      });

      it("is invalid after the readiness line without a result line", () => {
        const bwrap = writeExecutable("bwrap", "echo approval-ready\nexit 1");
        const run = qualify(approvalOmp(), ["--checks", "approval", "--bwrap", bwrap]);
        expectSummary(run, "INVALID approval", 1);
      });
    });
  },
);
