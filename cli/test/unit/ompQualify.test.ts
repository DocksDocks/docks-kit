/**
 * `cli/scripts/omp-qualify.ts` on stub `omp` executables: each broken output must give its named result and exit
 * code, and no broken check may print `PASS`. The stubs are POSIX shell scripts in a temporary folder of the test.
 * The command runs with HOME set to that folder, so the scratch folders that the checkout launcher makes for each
 * check stay out of the real home. No case needs an installed omp, the network, or a credential.
 *
 * The command and the checkout launcher are POSIX-only: on Windows the command exits 2 with the line
 * `omp-qualify.ts runs on Linux and macOS only`, and that is the only case that runs there.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { isObject, type Json, parseJson } from "../../src/engine-native/jq";
import type { JsonObject } from "../../src/engine-native/sharedTypes";
import {
  shellQuote,
  writeLauncherScript,
} from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { REPO_DIR } from "../lib/goldenResources";

const WINDOWS = process.platform === "win32";
const SCRIPT = join(REPO_DIR, "cli", "scripts", "omp-qualify.ts");
const PLATFORM_LINE = "omp-qualify.ts runs on Linux and macOS only";
/**
 * Each case starts the command, which starts the checkout launcher two times per check. Under the full parallel
 * gate one case can take tens of seconds, so every case has this ceiling.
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

/** Where the command runs: the script of a checkout copy, and a folder first on PATH. */
interface QualifyOptions {
  readonly script?: string;
  readonly pathFirst?: string;
}

/** Runs the command with `--report` on the stub and returns the exit code, the printed lines, and the report. */
function qualify(
  omp: string,
  extra: readonly string[],
  version = "9.9.9",
  options: QualifyOptions = {},
): Run {
  stubCount += 1;
  const reportPath = join(root, `report-${String(stubCount)}.json`);
  const path = [options.pathFirst, process.env["PATH"]].filter(Boolean).join(delimiter);
  const result = spawnSync(
    BUN_RUNTIME,
    [
      options.script ?? SCRIPT,
      "--omp",
      omp,
      "--omp-version",
      version,
      "--report",
      reportPath,
      ...extra,
    ],
    {
      cwd: REPO_DIR,
      encoding: "utf8",
      env: { ...process.env, HOME: home, PATH: path },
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

/**
 * A folder that holds only a `bun` stub, which appends its arguments to `log` and then runs the real Bun, so the
 * checkout launcher still works. Put it first on PATH to see each Bun command that the command starts.
 */
function bunLogger(log: string): string {
  return dirname(
    writeExecutable(
      "bun",
      `printf '%s\\n' "$*" >> ${shellQuote(log)}\nexec ${shellQuote(BUN_RUNTIME)} "$@"`,
    ),
  );
}

/** The Bun commands that the `bun` stub logged. */
function bunCalls(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

/**
 * A copy of the checkout files that git lists (tracked and untracked, not ignored), without `skip`, with the
 * `node_modules` of the checkout linked. Returns the folder of the copy.
 */
function checkoutCopy(skip: string): string {
  stubCount += 1;
  const copy = join(root, `${String(stubCount)}-checkout`);
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: REPO_DIR, encoding: "utf8" },
  );
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  for (const file of new Set(listed.stdout.split("\0").filter(Boolean))) {
    const source = join(REPO_DIR, file);
    if (file === skip || !existsSync(source) || !statSync(source).isFile()) continue;
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    copyFileSync(source, join(copy, file));
    chmodSync(join(copy, file), statSync(source).mode & 0o777);
  }
  symlinkSync(join(REPO_DIR, "node_modules"), join(copy, "node_modules"));
  return copy;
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
        expected: "omp/9.9.9",
        observed: "omp/1.0.0",
      });
    });

    it("reports a prerelease version as invalid", () => {
      const run = qualify(stubOmp(log, { version: "echo omp/19.4.1-rc.1" }), [], "19.4.1");
      expectSummary(run, "INVALID version", 1);
      expect(check(run, "version")["details"]).toMatchObject({
        expected: "omp/19.4.1",
        observed: "omp/19.4.1-rc.1",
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

    it("reports approval as invalid without an install when cli/sdk-check/bun.lock is missing", () => {
      const copy = checkoutCopy("cli/sdk-check/bun.lock");
      const bunLog = join(root, `bun-${String(stubCount)}.log`);
      const run = qualify(stubOmp(log, {}), ["--checks", "approval"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        pathFirst: bunLogger(bunLog),
      });
      expectSummary(run, "INVALID approval", 1);
      expect(check(run, "approval")["reason"]).toMatch(/bun\.lock is missing/);
      expect(bunCalls(bunLog).filter((call) => call.split(" ").includes("install"))).toEqual([]);
    });

    it("reports approval as unavailable without an install when the SDK pins another version", () => {
      const manifest = parseJson(
        readFileSync(join(REPO_DIR, "cli", "sdk-check", "package.json"), "utf8"),
      );
      const devDependencies =
        manifest !== undefined && isObject(manifest) ? manifest["devDependencies"] : undefined;
      const pinned =
        devDependencies !== undefined && isObject(devDependencies)
          ? devDependencies["@oh-my-pi/pi-coding-agent"]
          : undefined;
      expect(pinned).not.toBe("19.2.1");
      stubCount += 1;
      const bunLog = join(root, `bun-${String(stubCount)}.log`);
      const run = qualify(
        stubOmp(log, { version: "echo omp/19.2.1" }),
        ["--checks", "approval"],
        "19.2.1",
        { pathFirst: bunLogger(bunLog) },
      );
      expectSummary(run, "UNAVAILABLE approval", 3);
      expect(check(run, "approval")["reason"]).toContain(
        `pins @oh-my-pi/pi-coding-agent ${String(pinned)}`,
      );
      expect(bunCalls(bunLog).filter((call) => call.split(" ").includes("install"))).toEqual([]);
    });

    it("writes a scratch docks-kit script that runs a launcher whose path holds an apostrophe", () => {
      const folder = join(root, "it's a checkout");
      mkdirSync(folder);
      const output = join(root, "launcher-arguments.txt");
      const launcher = join(folder, "docks-kit");
      writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(output)}\n`);
      chmodSync(launcher, 0o755);
      const bin = join(root, "launcher-bin");
      mkdirSync(bin);
      const result = spawnSync(writeLauncherScript(bin, launcher), ["scratch", "new", "a b"], {
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("scratch\nnew\na b\n");
    });
  },
);
