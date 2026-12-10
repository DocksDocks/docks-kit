/**
 * `cli/scripts/omp-qualify.ts` on stub `omp` executables: each broken output must give its named result and exit
 * code, and no broken check may print `PASS`. The stubs are POSIX shell scripts in a temporary folder of the test;
 * each stub logs its own calls, so a case can assert which omp commands ran. The command runs with HOME set to that
 * folder, so the scratch folders that the checkout launcher makes for each check stay out of the real home. No case
 * needs an installed omp, the network, or a credential.
 *
 * The command and the checkout launcher are POSIX-only: on Windows the command exits 2 with the line
 * `omp-qualify.ts runs on Linux and macOS only`, and that is the only case that runs there.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse, stringify } from "yaml";

import { isObject, type Json, parseJson } from "../../src/engine-native/jq";
import type { JsonObject } from "../../src/engine-native/sharedTypes";
import {
  shellQuote,
  writeLauncherScript,
} from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { socketFileName } from "../../talk/transport/endpoint";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { REPO_DIR } from "../lib/goldenResources";
import { CASES, shellCalls } from "../lib/ompTriggerCases";
import { TRIGGER_RULE_NAMES, toolArgumentText, type TriggerToolCall } from "../lib/ompTriggerRules";
import { registerSuiteCleanup } from "../lib/suiteCleanup";

const WINDOWS = process.platform === "win32";
const SCRIPT = join(REPO_DIR, "cli", "scripts", "omp-qualify.ts");
const PLATFORM_LINE = "omp-qualify.ts runs on Linux and macOS only";
/**
 * Each case starts the command, which starts the checkout launcher two times per check. Under the full parallel
 * gate one case can take tens of seconds, so every case has this ceiling.
 */
const CASE_TIMEOUT_MS = 120_000;
/** The exit status of the `bun` stub when the command asks it to install packages. */
const INSTALL_REFUSED = 97;

interface Run {
  readonly code: number | null;
  readonly lines: readonly string[];
  readonly stderr: string;
  readonly report: JsonObject;
}

const root = mkdtempSync(join(tmpdir(), "omp-qualify-test-"));
const home = join(root, "home");
// `docks-kit scratch remove` trusts the scratch root only when no other user can change a folder above it.
mkdirSync(home, { mode: 0o700 });
/**
 * The temporary root of each command (TMPDIR), where the qualifier and the V6 driver make the talk registry folders:
 * a short private folder beside `root`, not above HOME. `docks-kit scratch remove` refuses a temporary root that
 * holds HOME, and a long root, such as the macOS default `/var/folders/.../T`, leaves no room in `sun_path` (104
 * bytes with the null byte on macOS) for a talk socket path.
 */
const temporary = WINDOWS ? join(root, "tmp") : mkdtempSync("/tmp/oq-");
if (WINDOWS) mkdirSync(temporary, { mode: 0o700 });
/** The longest talk socket path in a registry folder of `temporary`, which must fit macOS's 103 bytes. */
const longestFixtureSocket = join(realpathSync(temporary), "dkt-XXXXXX", socketFileName(4_194_304));

/** Fails a smoke fixture at once when `temporary` is too long for the talk socket paths of its registry folders. */
function expectShortTemporaryRoot(): void {
  expect(Buffer.byteLength(longestFixtureSocket)).toBeLessThanOrEqual(103);
}

/** Removes the fixture roots of the file, one after the other. */
function removeFixtureRoots(): void {
  rmSync(root, { recursive: true, force: true });
  rmSync(temporary, { recursive: true, force: true });
}
/**
 * The limit of the suite cleanup. Before the cleanup, `root` held about 58,000 entries; a tree of that size took
 * 0.85 s to remove idle and 3.73 s with 40 busy processes and four direct-I/O writers (plan #396, E9), and the
 * release runner overran the default 10 s hook limit. 60 s is 16 times the loaded removal time.
 */
const SUITE_CLEANUP_MS = 60_000;
registerSuiteCleanup(removeFixtureRoots, SUITE_CLEANUP_MS);

let stubCount = 0;

/** Writes one executable POSIX shell script into its own folder of the temporary folder and returns its path. */
function writeExecutable(name: string, body: string): string {
  stubCount += 1;
  const folder = join(root, `${String(stubCount)}-${name}`);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** The call log of a stub omp, beside the stub. */
function callLog(stub: string): string {
  return join(dirname(stub), "calls.log");
}

/** The calls that a stub omp logged, one line of arguments per call. */
function ompCalls(stub: string): string[] {
  const log = callLog(stub);
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

/**
 * A stub omp: each call appends its arguments to its own call log, and each command gets its shell code. With
 * `ttsrInput`, a folder, each `ttsr` call writes its standard input to a new file in that folder; the calls run in
 * parallel, so one shared file could mix their inputs.
 */
function stubOmp(commands: {
  version?: string;
  config?: string;
  ttsr?: string;
  models?: string;
  ttsrInput?: string;
}): string {
  stubCount += 1;
  const folder = join(root, `${String(stubCount)}-omp`);
  mkdirSync(folder, { recursive: true });
  const stub = join(folder, "omp");
  const input =
    commands.ttsrInput === undefined
      ? "cat > /dev/null"
      : `cat > "$(mktemp ${shellQuote(join(commands.ttsrInput, "input.XXXXXX"))})"`;
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${shellQuote(callLog(stub))}`,
      'case "$1" in',
      `  --version) ${commands.version ?? "echo omp/9.9.9"} ;;`,
      `  config) ${commands.config ?? "echo '{}'"} ;;`,
      `  ttsr) ${input}; ${commands.ttsr ?? "echo '{}'"} ;;`,
      `  models) ${commands.models ?? `echo '{"models":[]}'`} ;;`,
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  return stub;
}

/**
 * Where the command runs: the script of a checkout copy, a folder first on PATH, the report path, the working folder
 * (the checkout by default), and variables that replace the ones of the command environment.
 */
interface QualifyOptions {
  readonly script?: string;
  readonly pathFirst?: string;
  readonly reportPath?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** Runs the command with `--report` and returns the exit code, the printed lines, and the report. */
function qualify(
  omp: string,
  extra: readonly string[],
  version = "9.9.9",
  options: QualifyOptions = {},
): Run {
  stubCount += 1;
  const reportPath = options.reportPath ?? join(root, `report-${String(stubCount)}.json`);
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
      cwd: options.cwd ?? REPO_DIR,
      encoding: "utf8",
      env: { ...process.env, HOME: home, TMPDIR: temporary, PATH: path, ...options.env },
      timeout: CASE_TIMEOUT_MS,
    },
  );
  const report =
    existsSync(reportPath) && statSync(reportPath).isFile()
      ? parseJson(readFileSync(reportPath, "utf8"))
      : undefined;
  return {
    code: result.status,
    lines: result.stdout.split("\n").filter(Boolean),
    stderr: result.stderr,
    report: report !== undefined && isObject(report) ? report : {},
  };
}

/** The `ttsr test` processes that run at a time in the command (`RULE_PARALLELISM`). */
const RULE_PARALLELISM = 8;

/** The lines of a file that stubs append to, or none when it does not exist yet. */
function fileLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

/** True when no process with the id `pid` is left. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

/** The longest life of a fixture process whose release never comes, in steps of 0.1 s of `waitForRelease`. */
const LIFETIME_STEPS = 600;

/**
 * POSIX shell code that waits until the file `release` exists, at most 60 s: the finite life and the exit channel
 * of a fixture process that the command under test starts. The test owns the release file (`releaseAfterTest`).
 */
function waitForRelease(release: string): string {
  return `n=0; while [ ! -e ${release} ] && [ "$n" -lt ${String(LIFETIME_STEPS)} ]; do sleep 0.1; n=$((n + 1)); done`;
}

/**
 * A release file of this test, for `waitForRelease` (its argument is the quoted path). The teardown, registered now,
 * before the command starts, creates the file, so each fixture process that waits for it ends; then it waits up to
 * 3 s, with probes that send nothing, for the processes whose ids lead the lines of the files `files`. The teardown
 * never signals a recorded process id or process group.
 */
function releaseAfterTest(...files: string[]): string {
  stubCount += 1;
  const release = join(root, `release-${String(stubCount)}`);
  onTestFinished(async () => {
    writeFileSync(release, "");
    const until = Date.now() + 3_000;
    // The fixture processes are other processes that poll the release file, so no event here marks their end.
    while (
      Date.now() < until &&
      files
        .flatMap(fileLines)
        .map((line) => Number.parseInt(line, 10))
        .some((pid) => !processGone(pid))
    ) {
      const pause = Promise.withResolvers<void>();
      setTimeout(pause.resolve, 50);
      await pause.promise;
    }
  });
  return release;
}

/**
 * Starts the command (`script`, by default the qualifier of the checkout, with the extra variables `env`), waits until
 * `ready` holds, then sends SIGINT to the command process alone, as a terminal interrupt reaches it but not the
 * process groups of its programs. `afterInterrupt` runs once the command has printed that it stops on SIGINT, so it
 * runs after the interruption began. Returns the exit code and standard error. Each wait is bounded, and the command
 * gets SIGKILL after the test when it still runs.
 */
async function interruptWhen(options: {
  readonly omp: string;
  readonly extra: readonly string[];
  readonly version: string;
  readonly script?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly pathFirst?: string;
  readonly reportPath?: string;
  readonly ready: () => boolean;
  readonly afterInterrupt?: () => void;
}): Promise<{ code: number | null; stderr: string }> {
  const path = [options.pathFirst, process.env["PATH"]].filter(Boolean).join(delimiter);
  const report = options.reportPath === undefined ? [] : ["--report", options.reportPath];
  const child = spawn(
    BUN_RUNTIME,
    [
      options.script ?? SCRIPT,
      "--omp",
      options.omp,
      "--omp-version",
      options.version,
      ...report,
      ...options.extra,
    ],
    {
      cwd: REPO_DIR,
      env: { ...process.env, ...options.env, HOME: home, TMPDIR: temporary, PATH: path },
      stdio: ["ignore", "ignore", "pipe"],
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
  const limit = Date.now() + CASE_TIMEOUT_MS / 3;
  // The stubs are other processes that report through files, so no fake clock or event can replace this poll.
  while (!options.ready()) {
    if (Date.now() > limit)
      throw new Error(`the command did not reach the interrupt point: ${stderr}`);
    await new Promise((done) => setTimeout(done, 50));
  }
  child.kill("SIGINT");
  if (options.afterInterrupt !== undefined) {
    // The command reports through its standard error, so the poll waits for that line.
    while (!stderr.includes("SIGINT: stopping")) {
      if (Date.now() > limit) throw new Error(`the command did not report SIGINT: ${stderr}`);
      await new Promise((done) => setTimeout(done, 50));
    }
    options.afterInterrupt();
  }
  const code = await Promise.race([
    closed,
    new Promise<"running">((done) => setTimeout(() => done("running"), CASE_TIMEOUT_MS / 3)),
  ]);
  if (code === "running") throw new Error(`the command did not exit after SIGINT: ${stderr}`);
  return { code, stderr };
}

/** The version of the SDK that `cli/sdk-check/package.json` pins. */
function pinnedSdkVersion(): Json | undefined {
  const manifest = parseJson(
    readFileSync(join(REPO_DIR, "cli", "sdk-check", "package.json"), "utf8"),
  );
  const devDependencies =
    manifest !== undefined && isObject(manifest) ? manifest["devDependencies"] : undefined;
  return devDependencies !== undefined && isObject(devDependencies)
    ? devDependencies["@oh-my-pi/pi-coding-agent"]
    : undefined;
}

/**
 * A folder that holds only a `bun` stub, which appends one line per call to `log`, each argument in brackets so that
 * the argument boundaries stay. When its subcommand (the first argument) is `install` or `i`, it refuses (exit
 * `INSTALL_REFUSED`) without running Bun; it runs the real Bun for every other command, so the checkout launcher
 * still works. Put it first on PATH to see each Bun command that the command starts.
 */
function bunLogger(log: string): string {
  return dirname(
    writeExecutable(
      "bun",
      [
        `for argument in "$@"; do printf '[%s]' "$argument"; done >> ${shellQuote(log)}`,
        `printf '\\n' >> ${shellQuote(log)}`,
        `case "$1" in install | i) echo 'bun stub: install refused' >&2; exit ${String(INSTALL_REFUSED)} ;; esac`,
        `exec ${shellQuote(BUN_RUNTIME)} "$@"`,
      ].join("\n"),
    ),
  );
}

/** The install calls that the `bun` stub logged: the calls whose first argument is `install` or `i`. */
function installCalls(log: string): string[] {
  return (existsSync(log) ? readFileSync(log, "utf8").split("\n") : []).filter(
    (call) => call.startsWith("[install]") || call.startsWith("[i]"),
  );
}

/** The input text of each `rules` call of the shared trigger cases, as the gate must pass it to `ttsr test`. */
function expectedRuleInputs(): string[] {
  return TRIGGER_RULE_NAMES.flatMap((rule) => {
    const cases = CASES[rule];
    const calls: TriggerToolCall[] = [
      ...cases.wrong.flatMap(shellCalls),
      ...(cases.wrongCalls ?? []),
      ...cases.correct.flatMap(shellCalls),
      ...(cases.correctCalls ?? []),
    ];
    return calls.map((call) => toolArgumentText(call));
  });
}

/**
 * A copy of the checkout files that git does not ignore (`git ls-files --cached --others --exclude-standard`, so a
 * new module that is not staged yet is in it) with each file of `replace` replaced by its text, or left out when the
 * text is null, and the `node_modules` of the checkout linked. Returns the folder of the copy.
 */
function checkoutCopy(replace: Readonly<Record<string, string | null>>): string {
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
    const target = join(copy, file);
    if (replace[file] === null || !existsSync(source) || !statSync(source).isFile()) continue;
    mkdirSync(dirname(target), { recursive: true });
    const text = replace[file];
    if (text === undefined) copyFileSync(source, target);
    else writeFileSync(target, text);
    chmodSync(target, statSync(source).mode & 0o777);
  }
  symlinkSync(join(REPO_DIR, "node_modules"), join(copy, "node_modules"));
  return copy;
}

/**
 * Puts a POSIX shell wrapper in place of the checkout launcher of the copy `copy`: the wrapper runs `lines` and then
 * the real launcher, which stays beside it as `docks-kit.real` and still finds the copy from its own path.
 */
function wrapLauncher(copy: string, lines: readonly string[]): void {
  const launcher = join(copy, "docks-kit");
  renameSync(launcher, `${launcher}.real`);
  writeFileSync(
    launcher,
    ["#!/bin/sh", ...lines, `exec ${shellQuote(`${launcher}.real`)} "$@"`, ""].join("\n"),
  );
  chmodSync(launcher, 0o755);
}

/**
 * True when the process `pid` exists and is no zombie (`ps -o stat=`): a zombie runs no code, and on a host whose
 * first process does not reap orphans it can stay after the test.
 */
function processLive(pid: number): boolean {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout;
  return state.trim() !== "" && !state.trim().startsWith("Z");
}

/**
 * After the test, also after a failed assertion: removes each folder of `paths()` with the checkout launcher. Each
 * removal starts the launcher, which a loaded host can make slow, so the hook has the case ceiling.
 */
function removeAfterTest(paths: () => readonly string[]): void {
  onTestFinished(() => {
    for (const path of paths())
      if (existsSync(path))
        spawnSync(join(REPO_DIR, "docks-kit"), ["scratch", "remove", path], {
          env: { ...process.env, HOME: home, TMPDIR: temporary },
        });
  }, CASE_TIMEOUT_MS);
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

/** The per-selector results of the catalog check in the report. */
function selectorResults(run: Run): Record<string, { status: string; reason: string }> {
  const details = check(run, "catalog")["details"];
  const selectors = details !== undefined && isObject(details) ? details["selectors"] : undefined;
  const results: Record<string, { status: string; reason: string }> = {};
  for (const item of Array.isArray(selectors) ? selectors : []) {
    if (!isObject(item)) continue;
    const { selector, status, reason } = item;
    if (typeof selector === "string" && typeof status === "string" && typeof reason === "string")
      results[selector] = { status, reason };
  }
  return results;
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
    it("exits 2 with a usage line and runs no omp command without --omp-version", () => {
      const stub = stubOmp({});
      const result = spawnSync(BUN_RUNTIME, [SCRIPT, "--omp", stub], {
        cwd: REPO_DIR,
        encoding: "utf8",
        env: { ...process.env, HOME: home, TMPDIR: temporary },
      });
      expect(result.stdout).toContain("usage: bun cli/scripts/omp-qualify.ts");
      expect(result.status).toBe(2);
      expect(ompCalls(stub)).toEqual([]);
    });

    it("exits 2 and runs no omp command when --checks names a check twice", () => {
      const stub = stubOmp({});
      const run = qualify(stub, ["--checks", "config,config"]);
      expect(run.lines).toContain("--checks names config more than once");
      expect(run.code).toBe(2);
      expect(ompCalls(stub)).toEqual([]);
    });

    it("reports another version as invalid and runs only --version", () => {
      const stub = stubOmp({ version: "echo omp/1.0.0" });
      const run = qualify(stub, []);
      expectSummary(run, "INVALID version", 1);
      expect(
        run.lines.filter((line) => /^(PASS|MISMATCH|INVALID|UNAVAILABLE) /.test(line)),
      ).toEqual(["INVALID version"]);
      expect(check(run, "version")["details"]).toEqual({
        expected: "omp/9.9.9",
        observed: "omp/1.0.0",
        exit: 0,
        stdout: "omp/1.0.0\n",
        stderr: "",
        sent: "no signal",
      });
      expect(ompCalls(stub)).toEqual(["--version"]);
    });

    it("reports a prerelease version as invalid and runs only --version", () => {
      const stub = stubOmp({ version: "echo omp/19.4.1-rc.1" });
      const run = qualify(stub, [], "19.4.1");
      expectSummary(run, "INVALID version", 1);
      expect(check(run, "version")["details"]).toMatchObject({
        expected: "omp/19.4.1",
        observed: "omp/19.4.1-rc.1",
      });
      expect(ompCalls(stub)).toEqual(["--version"]);
    });

    it("writes the report as a private file and replaces a link at its path without following it", () => {
      const target = join(root, "link-target.txt");
      writeFileSync(target, "kept\n");
      const reportPath = join(root, "linked-report.json");
      symlinkSync(target, reportPath);
      const run = qualify(stubOmp({ version: "echo omp/1.0.0" }), [], "9.9.9", { reportPath });
      expect(run.code).toBe(1);
      expect(readFileSync(target, "utf8")).toBe("kept\n");
      expect(lstatSync(reportPath).isFile()).toBe(true);
      expect(statSync(reportPath).mode & 0o777).toBe(0o600);
      expect(check(run, "version")["result"]).toBe("invalid");
    });

    it("reports a malformed config listing as invalid and keeps both output streams in the report", () => {
      const run = qualify(
        stubOmp({ config: "echo 'not json'; echo 'first problem' >&2; echo 'second problem' >&2" }),
        ["--checks", "config"],
      );
      expectSummary(run, "INVALID config", 1);
      expect(check(run, "config")["reason"]).toMatch(/without a setting listing/);
      expect(check(run, "config")["details"]).toEqual({
        exit: 0,
        stdout: "not json\n",
        stderr: "first problem\nsecond problem\n",
      });
    });

    it("reports a listing without a SoT key as a mismatch", () => {
      const run = qualify(stubOmp({ config: "echo '{}'" }), ["--checks", "config"]);
      expectSummary(run, "MISMATCH config", 1);
      expect(JSON.stringify(check(run, "config")["details"])).toContain(
        '"key":"modelRoles.default","sot":',
      );
      expect(JSON.stringify(check(run, "config")["details"])).toContain('"reason":"no setting id"');
    });

    it("reports empty ttsr test output as invalid, and passes each case in its own layout", () => {
      const input = join(root, "ttsr-inputs");
      mkdirSync(input);
      const run = qualify(stubOmp({ ttsr: "true", ttsrInput: input }), ["--checks", "rules"]);
      expectSummary(run, "INVALID rules", 1);
      expect(check(run, "rules")["reason"]).toMatch(/printed no valid report/);
      const inputs = readdirSync(input).map((name) => readFileSync(join(input, name), "utf8"));
      expect([...inputs].sort()).toEqual(expectedRuleInputs().sort());
      // A named compact case and a named pretty case of the shared trigger cases, each in its own layout.
      const compact = toolArgumentText({ tool: "bash", command: "rm -rf build" });
      const pretty = Object.values(CASES)
        .flatMap((cases) => [...(cases.wrongCalls ?? []), ...(cases.correctCalls ?? [])])
        .find((call) => call.layout === "pretty");
      expect(pretty).toBeDefined();
      expect(compact).toBe('{"command":"rm -rf build"}');
      expect(inputs).toContain(compact);
      expect(inputs).toContain(toolArgumentText(pretty!));
      expect(toolArgumentText(pretty!)).toContain('{\n  "');
    });

    it("exits 1 with a diagnostic without paths and leaves no temporary file when the report cannot be renamed into place", () => {
      const reportPath = join(root, "report-folder");
      mkdirSync(reportPath);
      // Without the report error, the command exits 3: the SDK check pins another version.
      const run = qualify(
        stubOmp({ version: "echo omp/19.2.1" }),
        ["--checks", "approval"],
        "19.2.1",
        { reportPath },
      );
      expect(run.lines).toContain("UNAVAILABLE approval");
      expect(run.code).toBe(1);
      expect(run.stderr).toMatch(
        /^the report could not be written: rename the temporary file into place failed with E[A-Z]+$/m,
      );
      expect(run.stderr).not.toContain(root);
      expect(readdirSync(root).filter((name) => name.startsWith(".report-folder."))).toEqual([]);
    });

    it("reports discovery output without a kit rule as a mismatch", () => {
      const run = qualify(stubOmp({ ttsr: `echo '{"triggered":[],"notTriggered":[]}'` }), [
        "--checks",
        "discovery",
      ]);
      expectSummary(run, "MISMATCH discovery", 1);
      expect(check(run, "discovery")["counts"]).toMatchObject({ differences: 12 });
    });

    it("reports a rule that both lists of a report name as invalid", () => {
      const entry = `{"name":"file-removal","sourceProvider":"omp-plugins"}`;
      const run = qualify(
        stubOmp({ ttsr: `echo '{"triggered":[${entry}],"notTriggered":[${entry}]}'` }),
        ["--checks", "discovery"],
      );
      expectSummary(run, "INVALID discovery", 1);
      expect(check(run, "discovery")["counts"]).toMatchObject({ invalid: 12 });
    });

    it("reports a models.yml error that only the shipped files cause as config-rejected", () => {
      const models = [
        'if [ -f "$HOME/.omp-qualify/agent/models.yml" ]; then',
        "echo 'Warning: models.yml validation failed' >&2; fi;",
        `echo '{"models":[]}'`,
      ].join(" ");
      const run = qualify(stubOmp({ models }), ["--checks", "catalog"]);
      expectSummary(run, "MISMATCH catalog", 1);
      expect(check(run, "catalog")["reason"]).toBe("config-rejected");
    });

    it("reports a models --json failure in both homes as invalid, not as config-rejected", () => {
      const run = qualify(stubOmp({ models: "echo 'auth storage failed' >&2; exit 1" }), [
        "--checks",
        "catalog",
      ]);
      expectSummary(run, "INVALID catalog", 1);
      expect(check(run, "catalog")["reason"]).not.toBe("config-rejected");
      expect(check(run, "catalog")["reason"]).toMatch(/control models --json/);
    });

    it("reports an empty catalog as unavailable with exit 3", () => {
      const run = qualify(stubOmp({}), ["--checks", "catalog"]);
      expectSummary(run, "UNAVAILABLE catalog", 3);
      expect(JSON.stringify(check(run, "catalog")["details"])).toContain("missing login");
    });

    it("classifies each selector against the catalog rows of its provider", () => {
      const rows = {
        models: [
          {
            provider: "anthropic",
            id: "claude-opus-5-5",
            thinking: ["low", "medium", "high", "xhigh", "max"],
          },
          { provider: "openai-codex", id: "gpt-6.2-sol", thinking: ["low", "medium"] },
        ],
      };
      const run = qualify(stubOmp({ models: `echo '${JSON.stringify(rows)}'` }), [
        "--checks",
        "catalog",
      ]);
      expectSummary(run, "MISMATCH catalog", 1);
      const results = selectorResults(run);
      expect(results["anthropic/claude-opus-5-5:high"]?.status).toBe("exact");
      expect(results["openai-codex/gpt-6.2-sol:medium"]?.status).toBe("exact");
      expect(results["anthropic/claude-fable-5-2:medium"]).toEqual({
        status: "mismatch",
        reason: "the provider has rows, but not this id",
      });
      expect(results["openai-codex/gpt-6.2-sol:high"]?.status).toBe("mismatch");
      expect(results["openai-codex/gpt-6.2-sol:high"]?.reason).toMatch(/lacks high/);
    });

    it("reports approval as invalid without an install when cli/sdk-check/bun.lock is missing", () => {
      const copy = checkoutCopy({ "cli/sdk-check/bun.lock": null });
      const bunLog = join(root, `bun-${String(stubCount)}.log`);
      const run = qualify(stubOmp({}), ["--checks", "approval"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        pathFirst: bunLogger(bunLog),
      });
      expectSummary(run, "INVALID approval", 1);
      expect(check(run, "approval")["reason"]).toMatch(/bun\.lock is missing/);
      expect(installCalls(bunLog)).toEqual([]);
    });

    it.each([
      ["no pin", "{}\n"],
      ["a version range", '{"devDependencies":{"@oh-my-pi/pi-coding-agent":"^9.9.9"}}\n'],
    ])("reports approval as invalid without an install when the SDK manifest has %s", (_, text) => {
      const copy = checkoutCopy({ "cli/sdk-check/package.json": text });
      const bunLog = join(root, `bun-${String(stubCount)}.log`);
      const run = qualify(stubOmp({}), ["--checks", "approval"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        pathFirst: bunLogger(bunLog),
      });
      expectSummary(run, "INVALID approval", 1);
      expect(check(run, "approval")["reason"]).toMatch(
        /does not pin .* to one exact x\.y\.z version/,
      );
      expect(installCalls(bunLog)).toEqual([]);
    });

    it("reports approval as unavailable without an install when the SDK pins another version", () => {
      const pinned = pinnedSdkVersion();
      expect(pinned).not.toBe("19.2.1");
      stubCount += 1;
      const bunLog = join(root, `bun-${String(stubCount)}.log`);
      const run = qualify(
        stubOmp({ version: "echo omp/19.2.1" }),
        ["--checks", "approval"],
        "19.2.1",
        { pathFirst: bunLogger(bunLog) },
      );
      expectSummary(run, "UNAVAILABLE approval", 3);
      expect(check(run, "approval")["reason"]).toContain(
        `pins @oh-my-pi/pi-coding-agent ${String(pinned)}`,
      );
      expect(installCalls(bunLog)).toEqual([]);
    });

    it("on SIGINT during rules cases, starts no new case, stops each case, removes its home, and exits 130", async () => {
      stubCount += 1;
      const pids = join(root, `ttsr-pids-${String(stubCount)}.txt`);
      const homes = join(root, `ttsr-homes-${String(stubCount)}.txt`);
      const release = releaseAfterTest(pids);
      const stub = stubOmp({
        ttsr: `echo "$HOME" >> ${shellQuote(homes)}; echo $$ >> ${shellQuote(pids)}; ${waitForRelease(shellQuote(release))}`,
      });
      const run = await interruptWhen({
        omp: stub,
        extra: ["--checks", "rules"],
        version: "9.9.9",
        ready: () => fileLines(pids).length >= RULE_PARALLELISM,
      });
      expect(run.code).toBe(130);
      expect(run.stderr).toContain("SIGINT: stopping the running programs");
      expect(run.stderr).not.toContain(root);
      expect(fileLines(pids)).toHaveLength(RULE_PARALLELISM);
      expect(
        fileLines(pids)
          .map(Number)
          .filter((pid) => !processGone(pid)),
      ).toEqual([]);
      const folders = [...new Set(fileLines(homes).map((path) => dirname(path)))];
      expect(folders).toHaveLength(1);
      expect(folders.filter((folder) => existsSync(folder))).toEqual([]);
    });

    it("on SIGINT during the SDK install, stops the install, removes its home, reports the stopped check, and exits 130", async () => {
      const pinned = pinnedSdkVersion();
      expect(typeof pinned).toBe("string");
      const pids = join(root, "install-pids.txt");
      const folders = join(root, "install-folders.txt");
      const reportPath = join(root, "interrupted-report.json");
      const release = releaseAfterTest(pids);
      const bin = dirname(
        writeExecutable(
          "bun",
          [
            `if [ "$1" = install ]; then pwd >> ${shellQuote(folders)}; echo $$ >> ${shellQuote(pids)}; ${waitForRelease(shellQuote(release))}; exit 0; fi`,
            `exec ${shellQuote(BUN_RUNTIME)} "$@"`,
          ].join("\n"),
        ),
      );
      const run = await interruptWhen({
        omp: stubOmp({ version: `echo omp/${String(pinned)}` }),
        extra: ["--checks", "approval"],
        version: String(pinned),
        pathFirst: bin,
        reportPath,
        ready: () => fileLines(pids).length >= 1,
      });
      expect(run.code).toBe(130);
      expect(fileLines(pids)).toHaveLength(1);
      expect(
        fileLines(pids)
          .map(Number)
          .filter((pid) => !processGone(pid)),
      ).toEqual([]);
      // The install runs in `<home folder>/checkout/cli/sdk-check`.
      const [stage] = fileLines(folders);
      expect(stage).toBeDefined();
      expect(existsSync(dirname(dirname(dirname(stage!))))).toBe(false);
      const report = parseJson(readFileSync(reportPath, "utf8"));
      expect(report).toMatchObject({
        exitCode: 130,
        interrupted: { signal: "SIGINT", problems: [] },
        checks: { approval: { result: "invalid", details: { install: { code: null } } } },
      });
    });

    /**
     * Code for the start of `provisionRegistry` in a qualifier copy: it creates `<dir>/paused` (exclusively), then
     * waits until the test creates `<dir>/release`, at most `LIFETIME_STEPS` steps of 0.1 s, so the copy pauses
     * before it makes the registry folder of each smoke mode. Only the copy of one test has this code; it uses the
     * `existsSync` and `writeFileSync` that the qualifier imports. The test is another process that reports through a
     * file, so the copy polls for it.
     */
    function registryPause(dir: string): string {
      const paused = JSON.stringify(join(dir, "paused"));
      const release = JSON.stringify(join(dir, "release"));
      return [
        `  writeFileSync(${paused}, "", { flag: "wx" });`,
        `  for (let step = 0; step < ${String(LIFETIME_STEPS)} && !existsSync(${release}); step += 1) {`,
        "    const pause = Promise.withResolvers<void>();",
        "    setTimeout(pause.resolve, 100);",
        "    await pause.promise;",
        "  }",
        "",
      ].join("\n");
    }

    /**
     * A copy of the checkout whose qualifier has the smoke deadline and grace time of `times` and, when `times.modes`
     * is given, only those smoke modes, and the V6 driver `driver`, or the real driver when `driver` is undefined.
     * With `times.registryPause`, the qualifier of the copy pauses before each registry folder (`registryPause`).
     * With `times.rootsProbe`, the copy of `scratch.ts` appends the script path of its process (`process.argv[1]`)
     * to that file each time `allowedRemovalRoots` starts, so a test sees which process looked up the removal roots.
     * With `times.stallLookup`, the copy of `smokeFolders.ts` logs each `pathState` lookup of a path that holds
     * `fragment`, in the process whose script path ends with `program`, once the file `marker` exists, to
     * `<marker>.lookups`; the first `settled` of them (0 by default) run, and each later one never settles.
     */
    function smokeCopy(
      times: {
        deadline?: string;
        grace?: string;
        modes?: readonly string[];
        registryPause?: string;
        rootsProbe?: string;
        stallLookup?: {
          readonly program: string;
          readonly marker: string;
          readonly fragment: string;
          readonly settled?: number;
        };
      },
      driver?: readonly string[],
    ): string {
      expectShortTemporaryRoot();
      let qualifier = readFileSync(SCRIPT, "utf8");
      for (const [constant, value] of [
        ["SMOKE_TIMEOUT_MS", times.deadline],
        ["SMOKE_GRACE_MS", times.grace],
      ] as const) {
        if (value === undefined) continue;
        const pattern = new RegExp(`const ${constant} = [\\d_]+;`);
        expect(qualifier).toMatch(pattern);
        qualifier = qualifier.replace(pattern, `const ${constant} = ${value};`);
      }
      if (times.modes !== undefined) {
        const pattern = /const SMOKE_MODES = \[[^\]]*\] as const;/;
        expect(qualifier).toMatch(pattern);
        qualifier = qualifier.replace(
          pattern,
          `const SMOKE_MODES = ${JSON.stringify(times.modes)} as const;`,
        );
      }
      if (times.registryPause !== undefined) {
        const pause = registryPause(times.registryPause);
        const pattern =
          /async function provisionRegistry\(\): Promise<\{ folder\?: string; failure\?: string \}> \{\n/;
        expect(qualifier).toMatch(pattern);
        qualifier = qualifier.replace(pattern, (header) => `${header}${pause}`);
      }
      const replaced: Record<string, string> = { "cli/scripts/omp-qualify.ts": qualifier };
      if (times.rootsProbe !== undefined) {
        const file = "cli/src/engine-native/scratch.ts";
        const source = readFileSync(join(REPO_DIR, file), "utf8");
        const pattern =
          /export const allowedRemovalRoots = Effect\.fnUntraced\(function\* \(input: \{[^}]*\}\) \{\n/;
        expect(source).toMatch(pattern);
        const probe = `  require("node:fs").appendFileSync(${JSON.stringify(times.rootsProbe)}, \`\${process.argv[1]}\\n\`);\n`;
        replaced[file] = source.replace(pattern, (header) => `${header}${probe}`);
      }
      if (times.stallLookup !== undefined) {
        const { program, marker, fragment, settled = 0 } = times.stallLookup;
        const file = ".agents/skills/verify/scripts/smokeFolders.ts";
        const source = readFileSync(join(REPO_DIR, file), "utf8");
        const pattern = /export function pathState\([\s\S]*?\): Promise<PathState> \{\n/;
        expect(source).toMatch(pattern);
        const lookups = JSON.stringify(`${marker}.lookups`);
        const stall = [
          `  if (process.argv[1]?.endsWith(${JSON.stringify(program)}) && require("node:fs").existsSync(${JSON.stringify(marker)}) && path.includes(${JSON.stringify(fragment)})) {`,
          `    require("node:fs").appendFileSync(${lookups}, \`\${path}\\n\`);`,
          `    if (require("node:fs").readFileSync(${lookups}, "utf8").split("\\n").filter(Boolean).length > ${String(settled)})`,
          "      lstat = () => Promise.withResolvers<never>().promise;",
          "  }",
          "",
        ].join("\n");
        replaced[file] = source.replace(pattern, (header) => `${header}${stall}`);
      }
      return checkoutCopy({
        ...replaced,
        ...(driver === undefined
          ? {}
          : { ".agents/skills/verify/scripts/omp-smoke.ts": [...driver, ""].join("\n") }),
      });
    }

    /** The smoke mode entries of the report. */
    function smokeModes(run: Run): JsonObject[] {
      const details = check(run, "smoke")["details"];
      const modes = details !== undefined && isObject(details) ? details["modes"] : undefined;
      return Array.isArray(modes) ? modes.filter((mode) => isObject(mode)) : [];
    }

    /** The mode name, the exit status, and the release problems of each smoke mode in the report. */
    function smokeExits(run: Run): unknown {
      return smokeModes(run).map((mode) => [
        mode["mode"],
        mode["exit"] ?? null,
        mode["release"] ?? null,
      ]);
    }

    /** The `present after driver exit` lines of the first four smoke modes in the report. */
    function presentLines(run: Run): string[] {
      return smokeModes(run)
        .slice(0, 4)
        .flatMap((mode) => (Array.isArray(mode["present"]) ? mode["present"] : []))
        .filter((line) => typeof line === "string");
    }

    /**
     * A stub V6 driver for `smokeCopy`: it appends `<mode> <registry> <scratch> <TMPDIR>` to `records` and runs
     * `extra`, which can use `mode`, `scratch`, `registry`, and the exit status `code`; then it removes both folders
     * with the checkout launcher, prints one `cleanup:` line for each folder, and exits with `code` (0 by default), or
     * 3 when a folder stays.
     */
    function stubDriver(records: string, extra: readonly string[] = []): string[] {
      return [
        'import { appendFileSync, chmodSync, existsSync, writeFileSync } from "node:fs";',
        'import { spawnSync } from "node:child_process";',
        'import { parseArgs } from "node:util";',
        "const { values, positionals } = parseArgs({",
        '  options: { repo: { type: "string" }, omp: { type: "string" }, plugin: { type: "string" }, scratch: { type: "string" }, registry: { type: "string" } },',
        "  allowPositionals: true,",
        "});",
        'const mode = positionals[0] ?? "load";',
        "const scratch = values.scratch!;",
        "const registry = values.registry!;",
        `appendFileSync(${JSON.stringify(records)}, \`\${mode} \${registry} \${scratch} \${process.env.TMPDIR}\\n\`);`,
        // The imports stay used in each variant.
        "void chmodSync; void writeFileSync;",
        "let code = 0;",
        ...extra,
        "for (const folder of [scratch, registry]) {",
        '  spawnSync(`${values.repo}/docks-kit`, ["scratch", "remove", folder]);',
        "  if (existsSync(folder)) {",
        "    console.log(`cleanup: unconfirmed ${folder}: the launcher did not remove it`);",
        "    code = 3;",
        "  } else console.log(`cleanup: removed ${folder}`);",
        "}",
        "process.exit(code);",
      ];
    }

    /** The lines of a `stubDriver` record file. */
    function driverRecords(
      records: string,
    ): Array<{ mode: string; registry: string; scratch: string; tmpdir: string }> {
      return fileLines(records).map((line) => {
        const [mode = "", registry = "", scratch = "", temporaryRoot = ""] = line.split(" ");
        return { mode, registry, scratch, tmpdir: temporaryRoot };
      });
    }

    /**
     * A stub omp for the real V6 driver: `--version` prints `omp/9.9.9`, `ps list --all --json` prints an empty
     * daemon listing, and `ps stop` exits 0. Each other command records its process id, its run marker and
     * arguments, its HOME, and its talk registry folder, starts a sleeping process in its own session that ignores
     * SIGTERM and has a HOME outside the folders of the run (so only the run marker finds it), records the process id
     * of the sleeper with the arguments of the call once that setup is complete, and then hangs. The stub and its
     * sleeper end at the release file of the test (`waitForRelease`), at the latest after 60 s.
     */
    function hangingOmp(records: {
      homes: string;
      registries: string;
      pids: string;
      calls: string;
      omps: string;
      release: string;
    }): string {
      const sleeperScript = `trap "" TERM; ${waitForRelease('"$SLEEPER_RELEASE"')}`;
      const spawnSleeper = [
        `const sleeper = require("node:child_process").spawn("sh", ["-c", ${JSON.stringify(sleeperScript)}],`,
        '  { detached: true, stdio: "ignore", env: { ...process.env, HOME: "/" } });',
        'require("node:fs").appendFileSync(process.env.SLEEPER_PIDS, `${sleeper.pid} ${process.env.SLEEPER_CALL}\\n`);',
        "sleeper.unref();",
      ].join(" ");
      return writeExecutable(
        "omp",
        [
          'case "$1" in --version) echo omp/9.9.9; exit 0 ;; esac',
          `case "$1 $2" in "ps list") echo '{"daemon":null,"reports":[]}'; exit 0 ;; "ps stop") exit 0 ;; esac`,
          `printf '%s\\n' "$$" >> ${shellQuote(records.omps)}`,
          `printf '%s %s\\n' "$DOCKS_KIT_QUALIFY_RUN" "$*" >> ${shellQuote(records.calls)}`,
          `printf '%s\\n' "$HOME" >> ${shellQuote(records.homes)}`,
          `printf '%s\\n' "$DOCKS_KIT_TALK_DIR" >> ${shellQuote(records.registries)}`,
          `SLEEPER_PIDS=${shellQuote(records.pids)} SLEEPER_RELEASE=${shellQuote(records.release)} SLEEPER_CALL="$*" ${shellQuote(BUN_RUNTIME)} -e ${shellQuote(spawnSleeper)}`,
          waitForRelease(shellQuote(records.release)),
        ].join("\n"),
      );
    }

    /**
     * A stub omp for the real V6 driver that ends each command at once: `--version` prints `omp/9.9.9`, `ps list
     * --all --json` prints an empty daemon listing, `ps stop` exits 0, and each other command appends its HOME and its
     * talk registry folder to `records` as two NUL-terminated fields (so a path with spaces stays whole) and exits 0,
     * so each check of the mode fails and the driver reaches its cleanup by itself. `daemon` replaces the answers of
     * `ps list` and `ps stop`: the files of its `lists`, in order (the last one for each later call, counted for each
     * HOME), and the file of its `stop` reply; each `ps stop` then appends its unit id to `<records>.stops`.
     */
    function recordingOmp(
      records: string,
      daemon?: { readonly lists: readonly string[]; readonly stop: string },
    ): string {
      const lists = daemon?.lists ?? [];
      const listAnswer =
        daemon === undefined
          ? `echo '{"daemon":null,"reports":[]}'`
          : [
              'count="$HOME/.ps-list-count"; n=$(cat "$count" 2>/dev/null || echo 0); echo $((n + 1)) > "$count"',
              ...lists.map(
                (file, index) =>
                  `${index === 0 ? "if" : "elif"} [ "$n" -le ${String(index)} ]; then cat ${shellQuote(file)}`,
              ),
              `else cat ${shellQuote(lists.at(-1)!)}; fi`,
            ].join("\n");
      const stopAnswer =
        daemon === undefined
          ? ":"
          : `printf '%s\\n' "$3" >> ${shellQuote(`${records}.stops`)}; cat ${shellQuote(daemon.stop)}`;
      return writeExecutable(
        "omp",
        [
          'case "$1" in --version) echo omp/9.9.9; exit 0 ;; esac',
          `if [ "$1 $2" = "ps list" ]; then`,
          listAnswer,
          "exit 0",
          "fi",
          `if [ "$1 $2" = "ps stop" ]; then ${stopAnswer}; exit 0; fi`,
          `printf '%s\\000%s\\000' "$HOME" "$DOCKS_KIT_TALK_DIR" >> ${shellQuote(records)}`,
          "exit 0",
        ].join("\n"),
      );
    }

    /** The scratch folder (the folder of the HOME) and the registry folder of each call of a `recordingOmp` run. */
    function recordedFolders(records: string): Array<{ scratch: string; registry: string }> {
      const fields = existsSync(records) ? readFileSync(records, "utf8").split("\0") : [];
      const calls: Array<{ scratch: string; registry: string }> = [];
      for (let index = 0; index + 1 < fields.length; index += 2)
        calls.push({ scratch: dirname(fields[index]!), registry: fields[index + 1]! });
      return calls;
    }

    /** One line `<first word> <rest>` of a record file, split at the first space. */
    function splitRecord(line: string): [string, string] {
      const space = line.indexOf(" ");
      return space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
    }

    /**
     * The records of a `hangingOmp` run: the run marker and the arguments of each call, each completed sleeper setup
     * (its process id and the arguments of its call), and the folders of the run. It registers the release of the
     * stubs and their sleepers (`releaseAfterTest`) before the run starts.
     */
    function hangingRecords(name: string): {
      homes: string;
      registries: string;
      pids: string;
      calls: string;
      omps: string;
      release: string;
      callList: () => Array<{ marker: string; args: string }>;
      setups: () => Array<{ pid: number; args: string }>;
      sleepers: () => number[];
      folders: () => string[];
    } {
      expectShortTemporaryRoot();
      const pids = join(root, `${name}-pids.txt`);
      const omps = join(root, `${name}-omps.txt`);
      const records = {
        homes: join(root, `${name}-homes.txt`),
        registries: join(root, `${name}-registries.txt`),
        pids,
        calls: join(root, `${name}-calls.txt`),
        omps,
        release: releaseAfterTest(pids, omps),
      };
      const setups = (): Array<{ pid: number; args: string }> =>
        fileLines(records.pids).map((line) => {
          const [pid, args] = splitRecord(line);
          return { pid: Number(pid), args };
        });
      return {
        ...records,
        callList: () =>
          fileLines(records.calls).map((line) => {
            const [marker, args] = splitRecord(line);
            return { marker, args };
          }),
        setups,
        sleepers: () => setups().map((setup) => setup.pid),
        // The HOME of omp is `<scratch folder>/home`.
        folders: () => [
          ...new Set([
            ...fileLines(records.homes).map((path) => dirname(path)),
            ...fileLines(records.registries),
          ]),
        ],
      };
    }

    it("at the smoke deadline, gives the V6 driver its grace time after SIGTERM and leaves no process", () => {
      const pids = join(root, "smoke-pids.txt");
      const terms = join(root, "smoke-terms.txt");
      const release = releaseAfterTest(pids);
      // The stub driver is a real process that must get real signals, so its cleanup takes real time.
      const copy = smokeCopy({ deadline: "2_000" }, [
        // A driver that runs until a signal, and on SIGTERM takes 1 s for its cleanup before it exits. It also ends at
        // the release file of the test, at the latest after 60 s.
        'import { appendFileSync, existsSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(pids)}, \`\${process.pid}\\n\`);`,
        'process.on("SIGTERM", () => {',
        `  appendFileSync(${JSON.stringify(terms)}, "term\\n");`,
        "  setTimeout(() => process.exit(143), 1_000);",
        "});",
        `setInterval(() => { if (existsSync(${JSON.stringify(release)})) process.exit(0); }, 100);`,
        "setTimeout(() => process.exit(0), 60_000);",
      ]);
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      expect(smokeExits(run)).toEqual([
        ["load", "timeout", null],
        ["hooks", "timeout", null],
        ["agents", "timeout", null],
        ["plugin-only", "timeout", null],
        ["talk", null, null],
        ["talk-ui", null, null],
      ]);
      expect(fileLines(pids)).toHaveLength(4);
      expect(fileLines(terms)).toHaveLength(4);
      expect(
        fileLines(pids)
          .map(Number)
          .filter((pid) => !processGone(pid)),
      ).toEqual([]);
    });

    it.skipIf(process.platform !== "linux")(
      "keeps the folders of the real V6 driver while a marked process outlives its deadline",
      () => {
        const records = hangingRecords("marked");
        removeAfterTest(records.folders);
        // The driver gets 1 s after SIGTERM, less than its cleanup waits for a sleeper that ignores SIGTERM. Neither
        // the driver nor the qualifier signals the sleeper, so both folders of each mode stay.
        const copy = smokeCopy({ deadline: "6_000", grace: "1_000" });
        const run = qualify(hangingOmp(records), ["--checks", "smoke", "--no-talk"], "9.9.9", {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        });
        expectSummary(run, "INVALID smoke", 1);
        expect(
          smokeModes(run).map((mode) => [mode["mode"], mode["status"], mode["exit"] ?? null]),
        ).toEqual([
          ["load", "invalid", "timeout"],
          ["hooks", "invalid", "timeout"],
          ["agents", "invalid", "timeout"],
          ["plugin-only", "invalid", "timeout"],
          ["talk", "unavailable", null],
          ["talk-ui", "unavailable", null],
        ]);
        expect(records.folders()).toHaveLength(8);
        expect([...presentLines(run)].sort()).toEqual(
          records
            .folders()
            .map((folder) => `present after driver exit ${folder}`)
            .sort(),
        );
        expect(records.folders().filter((folder) => !existsSync(folder))).toEqual([]);
        expect(records.sleepers().length).toBeGreaterThanOrEqual(4);
        expect(records.sleepers().filter((pid) => !processLive(pid))).toEqual([]);
      },
    );

    it("passes a smoke mode whose driver removed its folders, with no qualifier sweep", () => {
      const count = join(root, "qualifier-ps-calls.txt");
      const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
      // The stub counts each `ps` call of the qualifier, which carries no run marker; the driver carries one.
      const bin = dirname(
        writeExecutable(
          "ps",
          [
            'if [ -z "$DOCKS_KIT_QUALIFY_RUN" ]; then',
            `  calls=$(cat ${shellQuote(count)} 2>/dev/null || echo 0)`,
            `  echo $((calls + 1)) > ${shellQuote(count)}`,
            "fi",
            `exec ${shellQuote(realPs)} "$@"`,
          ].join("\n"),
        ),
      );
      const records = join(root, "removed-driver-records.txt");
      const copy = smokeCopy({ deadline: "60_000" }, stubDriver(records));
      // A plugin folder that the user can read and search but not write (0555) is valid input: the snapshot copy
      // fills it before it applies that mode, and the release can still remove it.
      const extensions = join(copy, "SoT", ".omp", "plugin", "extensions");
      const extensionsMode = statSync(extensions).mode & 0o777;
      chmodSync(extensions, 0o555);
      let run: Run;
      try {
        run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
          pathFirst: bin,
        });
      } finally {
        chmodSync(extensions, extensionsMode);
      }
      expectSummary(run, "UNAVAILABLE smoke", 3);
      expect(
        smokeModes(run)
          .slice(0, 4)
          .map((mode) => [mode["status"], mode["release"] ?? null, mode["present"] ?? null]),
      ).toEqual([
        ["pass", null, null],
        ["pass", null, null],
        ["pass", null, null],
        ["pass", null, null],
      ]);
      // The qualifier scans twice: for the release of the version home, and for the release of the plugin snapshot
      // after the last mode. No scan is for a folder of a driver.
      expect(fileLines(count)).toEqual(["2"]);
      const folders = driverRecords(records).flatMap((record) => [record.scratch, record.registry]);
      expect(folders).toHaveLength(8);
      expect(folders.filter((folder) => existsSync(folder))).toEqual([]);
    });

    it("keeps the folders of a smoke mode and makes it invalid when ps fails during its sweep", () => {
      const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
      // `ps` fails only in the real driver, whose processes carry a run marker; the scans of the qualifier carry none.
      const bin = dirname(
        writeExecutable(
          "ps",
          [
            `if [ -n "$DOCKS_KIT_QUALIFY_RUN" ]; then echo 'ps stub: refused' >&2; exit 1; fi`,
            `exec ${shellQuote(realPs)} "$@"`,
          ].join("\n"),
        ),
      );
      // The daemon cleanup of the driver keeps both folders too when a stop reaches another unit than the listed one:
      // a stub `ps stop` that reports the detached unit, which it stopped by name, and a stub whose listing after the
      // stop shows that the detached unit ended beside the listed one. With two units to stop, a listing after the
      // first stop that shows the second one detached ends the daemon cleanup before a second stop.
      const live = "4f2b5c6d-8e9f-4a0b-9c1d-3e4f5a6b7c8d";
      const next = "6b4d7e8f-0a1b-4c2d-9e3f-5a6b7c8d9e0f";
      const detached = "5a3c6d7e-9f0a-4b1c-8d2e-4f5a6b7c8d9e";
      const json = (name: string, value: unknown): string => {
        const path = join(root, `daemon-${name}.json`);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const unit = (id: string, state: string, hold: string): unknown => ({
        id,
        state,
        policy: { hold },
      });
      const listing = (...units: unknown[]): unknown => ({
        daemon: { pid: 1 },
        reports: [{ units }],
      });
      const first = json(
        "first",
        listing(unit(live, "ready", "leases"), unit(detached, "ready", "detached")),
      );
      const stoppedDetached = json(
        "stopped-detached",
        listing(unit(live, "exited", "leases"), unit(detached, "exited", "detached")),
      );
      const twoToStop = json(
        "two-to-stop",
        listing(
          unit(live, "ready", "leases"),
          unit(next, "ready", "leases"),
          unit(detached, "ready", "detached"),
        ),
      );
      const nextDetached = json(
        "next-detached",
        listing(
          unit(live, "exited", "leases"),
          unit(next, "ready", "detached"),
          unit(detached, "ready", "detached"),
        ),
      );
      const wrongReply = json("wrong-reply", unit(detached, "exited", "detached"));
      const rightReply = json("right-reply", unit(live, "exited", "leases"));
      // The load mode alone, with no smoke deadline that ends the driver before its own cleanup.
      const copy = smokeCopy({ modes: ["load"] });
      for (const [name, daemon, pathFirst, reason, stops] of [
        ["ps-refused", undefined, bin, "the processes could not be listed", []],
        [
          "stop-reply",
          { lists: [first], stop: wrongReply },
          undefined,
          `the daemon cleanup failed: omp ps stop ${live} --json reported the unit ${detached}, not ${live}`,
          [live],
        ],
        [
          "stop-listing",
          { lists: [first, stoppedDetached], stop: rightReply },
          undefined,
          `the daemon cleanup failed: after omp ps stop ${live}, the unit ${detached}, detached and ready in the first listing, is exited`,
          [live],
        ],
        [
          "next-detached",
          { lists: [twoToStop, nextDetached], stop: rightReply },
          undefined,
          `the daemon cleanup failed: the unit ${next} became detached after the first listing`,
          [live],
        ],
      ] as const) {
        const records = join(root, `unswept-${name}-omp.txt`);
        const folders = (): string[] =>
          recordedFolders(records).flatMap((record) => [record.scratch, record.registry]);
        removeAfterTest(() => [...new Set(folders())]);
        const run = qualify(recordingOmp(records, daemon), ["--checks", "smoke"], "9.9.9", {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
          ...(pathFirst === undefined ? {} : { pathFirst }),
        });
        expectSummary(run, "INVALID smoke", 1);
        const [load] = smokeModes(run);
        expect([name, load?.["exit"], fileLines(`${records}.stops`)]).toEqual([name, 3, stops]);
        const used = [...new Set(folders())];
        expect(used).toHaveLength(2);
        const retained = String(load?.["stdout"] ?? "")
          .split("\n")
          .filter((line) => line.startsWith("cleanup: retained "));
        expect(retained).toHaveLength(2);
        for (const folder of used)
          expect(
            retained.find((line) => line.startsWith(`cleanup: retained ${folder}: `)),
          ).toContain(`cleanup: retained ${folder}: ${reason}`);
        expect([...presentLines(run)].sort()).toEqual(
          used.map((folder) => `present after driver exit ${folder}`).sort(),
        );
        expect(used.filter((folder) => !existsSync(folder))).toEqual([]);
      }
    });

    function freshScanCleanup(
      name: string,
      setup: { readonly member?: boolean; readonly stallBarrier?: boolean },
    ): { retained: string[]; members: string[] } {
      const live = "4f2b5c6d-8e9f-4a0b-9c1d-3e4f5a6b7c8d";
      const detached = "5a3c6d7e-9f0a-4b1c-8d2e-4f5a6b7c8d9e";
      const json = (file: string, value: unknown): string => {
        const path = join(root, `${name}-${file}.json`);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const daemon = setup.stallBarrier
        ? undefined
        : {
            lists: [
              json("list", {
                daemon: { pid: 1 },
                reports: [
                  {
                    units: [
                      { id: live, state: "ready", policy: { hold: "leases" } },
                      { id: detached, state: "ready", policy: { hold: "detached" } },
                    ],
                  },
                ],
              }),
            ],
            stop: json("stop", { id: detached, state: "exited", policy: { hold: "detached" } }),
          };
      const records = join(root, `${name}-omp.txt`);
      const members = join(root, `${name}-members.txt`);
      const release = releaseAfterTest(members);
      removeAfterTest(() => [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ]);
      const memberScript = `n=0; while kill -0 "$1" 2>/dev/null && [ ! -e ${shellQuote(release)} ] && [ "$n" -lt ${String(LIFETIME_STEPS)} ]; do sleep 0.1; n=$((n + 1)); done`;
      const spawnMember = [
        `const member = require("node:child_process").spawn("sh", ["-c", ${JSON.stringify(memberScript)}, "member", process.env.DRIVER_PID],`,
        '  { detached: true, stdio: "ignore" });',
        `require("node:fs").appendFileSync(${JSON.stringify(members)}, \`\${member.pid}\\n\`);`,
        "member.unref();",
      ].join(" ");
      const recording = recordingOmp(records, daemon);
      const omp = setup.member
        ? writeExecutable(
            "omp",
            [
              `if [ -n "$DOCKS_KIT_TALK_DIR" ] && [ "$1" != --version ] && [ "$1" != ps ] && mkdir ${shellQuote(`${members}.lock`)} 2>/dev/null; then`,
              `  DRIVER_PID=$PPID ${shellQuote(BUN_RUNTIME)} -e ${shellQuote(spawnMember)}`,
              "fi",
              `exec ${shellQuote(recording)} "$@"`,
            ].join("\n"),
          )
        : recording;
      const pattern = "const pendingScans = new Set<Promise<unknown>>();";
      const source = readFileSync(
        join(REPO_DIR, ".agents", "skills", "verify", "scripts", "omp-smoke.ts"),
        "utf8",
      );
      expect(source).toContain(pattern);
      const copy = smokeCopy(
        { modes: ["load"] },
        setup.stallBarrier
          ? source
              .replace(
                pattern,
                "const pendingScans = new Set<Promise<unknown>>([new Promise(() => {})]);",
              )
              .split("\n")
          : undefined,
      );
      const run = qualify(omp, ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      const [load] = smokeModes(run);
      expect(load?.["exit"]).toBe(3);
      const used = [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ];
      expect(used).toHaveLength(2);
      expect(used.filter((folder) => !existsSync(folder))).toEqual([]);
      const retained = String(load?.["stdout"] ?? "")
        .split("\n")
        .filter((line) => line.startsWith("cleanup: retained "));
      expect(retained).toHaveLength(2);
      const reason = setup.stallBarrier
        ? "a setup call or a registry scan of the run did not settle within the cleanup budget"
        : `the daemon cleanup failed: omp ps stop ${live} --json reported the unit ${detached}, not ${live}`;
      for (const folder of used)
        expect(retained.find((line) => line.startsWith(`cleanup: retained ${folder}: `))).toContain(
          `cleanup: retained ${folder}: ${reason}`,
        );
      return { retained, members: fileLines(members) };
    }

    it.skipIf(process.platform !== "linux")(
      "names the live run member that the fresh member scan found after a failed daemon call",
      () => {
        const { retained, members } = freshScanCleanup("fresh-live", { member: true });
        expect(members).toHaveLength(1);
        for (const line of retained) {
          const listed =
            /; the process\(es\) ([\d, ]+) of the run did not end by the sweep cutoff; the sweep sent no signal/.exec(
              line,
            )?.[1];
          expect(listed?.split(", ")).toContain(members[0]!);
          expect(line).not.toContain("the fresh member scan found no run member");
        }
      },
    );

    it("names the empty fresh member scan after a failed daemon call", () => {
      const { retained } = freshScanCleanup("fresh-empty", {});
      for (const line of retained)
        expect(line).toMatch(/; the fresh member scan found no run member$/);
    });

    it("names no fresh member scan when the retention barrier does not settle", () => {
      const { retained } = freshScanCleanup("fresh-stalled", { stallBarrier: true });
      for (const line of retained)
        expect(line).toMatch(/; no member scan ran, as setup or scan work did not stop$/);
    });

    it.each([
      // A valid line, so only the exit status shows the failure.
      ["fails", "echo '    1 Ss /sbin/init'; exit 1"],
      ["prints a line without a process id", "echo 'not a process line'"],
    ])(
      "keeps the home and makes the check invalid when ps %s, as no process scan is no empty scan",
      (_, body) => {
        const bin = dirname(writeExecutable("ps", body));
        const run = qualify(stubOmp({}), ["--checks", "config"], "9.9.9", { pathFirst: bin });
        const details = check(run, "version")["details"];
        const release = details !== undefined && isObject(details) ? details["release"] : undefined;
        const kept = (Array.isArray(release) ? release : []).flatMap((problem) =>
          isObject(problem) && typeof problem["folder"] === "string" ? [problem["folder"]] : [],
        );
        removeAfterTest(() => kept);
        expectSummary(run, "INVALID version", 1);
        expect(check(run, "version")["reason"]).toMatch(/^could not release the scratch folder /);
        expect(JSON.stringify(release)).toContain("the processes could not be listed");
        expect(kept).toHaveLength(1);
        expect(existsSync(kept[0]!)).toBe(true);
      },
    );

    it.skipIf(process.platform !== "linux")(
      "makes a check invalid while a process with only its run marker runs",
      () => {
        const pids = join(root, "home-marker-pids.txt");
        const releaseFile = releaseAfterTest(pids);
        // `--version` leaves a sleeper in its own session that ignores SIGTERM and has a HOME outside the home; it
        // ends at the release file of the test.
        const sleeperScript = `trap "" TERM; ${waitForRelease(shellQuote(releaseFile))}`;
        const spawnSleeper = [
          `const sleeper = require("node:child_process").spawn("sh", ["-c", ${JSON.stringify(sleeperScript)}],`,
          '  { detached: true, stdio: "ignore", env: { ...process.env, HOME: "/" } });',
          `require("node:fs").appendFileSync(${JSON.stringify(pids)}, \`\${sleeper.pid}\\n\`);`,
          "sleeper.unref();",
        ].join(" ");
        const run = qualify(
          stubOmp({
            version: `${shellQuote(BUN_RUNTIME)} -e ${shellQuote(spawnSleeper)}; echo omp/9.9.9`,
          }),
          ["--checks", "config"],
        );
        const details = check(run, "version")["details"];
        const release = details !== undefined && isObject(details) ? details["release"] : undefined;
        const kept = (Array.isArray(release) ? release : []).flatMap((problem) =>
          isObject(problem) &&
          typeof problem["kept"] === "string" &&
          typeof problem["folder"] === "string"
            ? [problem["folder"]]
            : [],
        );
        removeAfterTest(() => kept);
        expectSummary(run, "INVALID version", 1);
        expect(check(run, "version")["reason"]).toMatch(/^could not release the scratch folder /);
        expect(kept).toHaveLength(1);
        expect(existsSync(kept[0]!)).toBe(true);
        expect(fileLines(pids)).toHaveLength(1);
        expect(fileLines(pids).map(Number).filter(processLive)).toHaveLength(1);
      },
    );

    it.skipIf(process.platform !== "linux")(
      "on SIGTERM, the V6 driver alone keeps its folders while a process with its run marker runs",
      async () => {
        const records = hangingRecords("standalone");
        removeAfterTest(records.folders);
        // `hangingRecords` registered the release of the stubs and the sleepers; the teardown stops the driver, a
        // direct child of the test, through its handle.
        const driver = spawn(
          BUN_RUNTIME,
          [
            join(REPO_DIR, ".agents", "skills", "verify", "scripts", "omp-smoke.ts"),
            "--repo",
            REPO_DIR,
            "--omp",
            hangingOmp(records),
          ],
          {
            cwd: REPO_DIR,
            env: { ...process.env, HOME: home, TMPDIR: temporary },
            stdio: "ignore",
          },
        );
        onTestFinished(() => {
          if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL");
        });
        const closed = Promise.withResolvers<number | null>();
        driver.on("close", (code) => closed.resolve(code));
        const limit = Date.now() + CASE_TIMEOUT_MS / 3;
        // The driver and the stub are other processes that report through files, so this poll waits for them.
        while (records.sleepers().length === 0) {
          if (Date.now() > limit) throw new Error("the stub omp did not start its sleeper");
          await new Promise((done) => setTimeout(done, 50));
        }
        const sent = Date.now();
        driver.kill("SIGTERM");
        expect(await closed.promise).toBe(143);
        expect(Date.now() - sent).toBeLessThan(30_000);
        expect(records.sleepers()).toHaveLength(1);
        expect(records.sleepers().filter(processLive)).toEqual(records.sleepers());
        expect(records.folders()).toHaveLength(2);
        expect(records.folders().filter((folder) => !existsSync(folder))).toEqual([]);
      },
    );

    it("refuses --scratch and --registry that name one folder through a linked parent", () => {
      const folder = mkdtempSync(join(root, "supplied-one-"));
      const alias = join(root, "supplied-alias");
      symlinkSync(root, alias);
      const result = spawnSync(
        BUN_RUNTIME,
        [
          join(REPO_DIR, ".agents", "skills", "verify", "scripts", "omp-smoke.ts"),
          "--repo",
          REPO_DIR,
          "--scratch",
          folder,
          "--registry",
          join(alias, basename(folder)),
        ],
        { cwd: REPO_DIR, encoding: "utf8", env: { ...process.env, HOME: home, TMPDIR: temporary } },
      );
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("--scratch and --registry name one folder");
      expect(existsSync(folder)).toBe(true);
    });

    it("refuses supplied folders that are not empty private folders", () => {
      const scratchFolder = mkdtempSync(join(root, "supplied-"));
      const registry = mkdtempSync(join(root, "supplied-"));
      writeFileSync(join(scratchFolder, "kept.txt"), "kept\n");
      const result = spawnSync(
        BUN_RUNTIME,
        [
          join(REPO_DIR, ".agents", "skills", "verify", "scripts", "omp-smoke.ts"),
          "--repo",
          REPO_DIR,
          "--scratch",
          scratchFolder,
          "--registry",
          registry,
        ],
        { cwd: REPO_DIR, encoding: "utf8", env: { ...process.env, HOME: home, TMPDIR: temporary } },
      );
      expect(result.status).toBe(2);
      expect(result.stdout).toContain(`${scratchFolder} is not empty`);
      expect(readFileSync(join(scratchFolder, "kept.txt"), "utf8")).toBe("kept\n");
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

    it("passes one absolute TMPDIR when TMPDIR is relative", () => {
      const cwd = mkdtempSync(join(temporary, "rel-"));
      mkdirSync(join(cwd, "t"), { mode: 0o700 });
      const launcherLog = join(root, "relative-launcher.txt");
      const records = join(root, "relative-records.txt");
      const copy = smokeCopy({ deadline: "60_000" }, stubDriver(records));
      wrapLauncher(copy, [`printf '%s\\n' "$TMPDIR" >> ${shellQuote(launcherLog)}`]);
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        cwd,
        env: { TMPDIR: "t" },
      });
      expectSummary(run, "UNAVAILABLE smoke", 3);
      expect(check(run, "smoke")["counts"]).toMatchObject({ pass: 4 });
      const absolute = join(realpathSync(cwd), "t");
      expect(driverRecords(records).map((record) => record.tmpdir)).toEqual([
        absolute,
        absolute,
        absolute,
        absolute,
      ]);
      // The version home and each smoke mode call the launcher, and each driver calls it once for each folder.
      expect(fileLines(launcherLog).length).toBeGreaterThanOrEqual(14);
      expect([...new Set(fileLines(launcherLog))]).toEqual([absolute]);
    });

    it("skips a temporary root that is a regular file", () => {
      const file = join(temporary, "temporary-root-file");
      writeFileSync(file, "");
      chmodSync(file, 0o600);
      const records = join(root, "file-root-records.txt");
      const copy = smokeCopy({ deadline: "60_000" }, stubDriver(records));
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        env: { TMPDIR: file },
      });
      expectSummary(run, "UNAVAILABLE smoke", 3);
      expect(check(run, "smoke")["counts"]).toMatchObject({ pass: 4 });
      const written = driverRecords(records);
      expect(written).toHaveLength(4);
      expect(written.filter((record) => record.registry.startsWith(`${file}${sep}`))).toEqual([]);
      expect(
        written.flatMap((record) => [record.scratch, record.registry]).filter(existsSync),
      ).toEqual([]);
    });

    it("reads the registry roots for each smoke mode", () => {
      const tmp = realpathSync(mkdtempSync(join(temporary, "roots-")));
      onTestFinished(() => chmodSync(tmp, 0o700));
      const records = join(root, "roots-records.txt");
      // After the load mode removed its folders, its driver makes the temporary root writable for the group.
      const copy = smokeCopy(
        { deadline: "60_000" },
        stubDriver(records, [
          `if (mode === "load") process.on("exit", () => chmodSync(${JSON.stringify(tmp)}, 0o770));`,
        ]),
      );
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        env: { TMPDIR: tmp },
      });
      expectSummary(run, "UNAVAILABLE smoke", 3);
      expect(check(run, "smoke")["counts"]).toMatchObject({ pass: 4 });
      const written = driverRecords(records);
      expect(written.map((record) => record.mode)).toEqual([
        "load",
        "hooks",
        "agents",
        "plugin-only",
      ]);
      expect(written[0]!.registry.startsWith(`${tmp}${sep}`)).toBe(true);
      expect(
        written.slice(1).filter((record) => record.registry.startsWith(`${tmp}${sep}`)),
      ).toEqual([]);
      expect(
        written.flatMap((record) => [record.scratch, record.registry]).filter(existsSync),
      ).toEqual([]);
    });

    it("falls back from an excluded temporary root and removes both folders", () => {
      const tmp = realpathSync(mkdtempSync(join(temporary, "shared-")));
      chmodSync(tmp, 0o770);
      onTestFinished(() => chmodSync(tmp, 0o700));
      const records = join(root, "shared-omp.txt");
      const folders = (): string[] => [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ];
      removeAfterTest(folders);
      // The real V6 driver in the load mode: its checks fail on the stub omp, and it removes both folders itself.
      const copy = smokeCopy({ modes: ["load"] });
      const run = qualify(recordingOmp(records), ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        env: { TMPDIR: tmp },
      });
      expectSummary(run, "MISMATCH smoke", 1);
      const [load] = smokeModes(run);
      expect([load?.["status"], load?.["exit"], load?.["present"] ?? null]).toEqual([
        "mismatch",
        1,
        null,
      ]);
      const registries = [...new Set(recordedFolders(records).map((record) => record.registry))];
      expect(registries).toHaveLength(1);
      const registry = registries[0]!;
      // The registry lies in the first root after the excluded temporary root that can hold it.
      expect(registry.startsWith(`${tmp}${sep}`)).toBe(false);
      expect(basename(registry)).toMatch(/^dkt-/);
      expect([
        realpathSync("/tmp"),
        realpathSync("/var/tmp"),
        join(home, ".cache", "docks-kit", "scratch"),
      ]).toContain(dirname(registry));
      const stdout = String(load?.["stdout"] ?? "");
      expect(folders()).toHaveLength(2);
      for (const folder of folders()) expect(stdout).toContain(`cleanup: removed ${folder}\n`);
      expect(folders().filter(existsSync)).toEqual([]);
    });

    it.each([
      ["config", "MISMATCH config", 1, "zzSnapshot"],
      ["catalog", "UNAVAILABLE catalog", 3, "zz/snapshot"],
    ] as const)("reads one shipped snapshot: %s", (name, summary, code, added) => {
      const copy = checkoutCopy({});
      const shipped = shellQuote(join(copy, "SoT", ".omp", "config.yml"));
      // In a home with the shipped files, the stub changes the shipped config.yml of the copy once.
      const edit =
        name === "config"
          ? `printf 'zzSnapshot: 1\\n' >> ${shipped}`
          : `awk '{ print } /^modelRoles:$/ { print "  zz: zz/snapshot" }' ${shipped} > ${shipped}.new && mv ${shipped}.new ${shipped}`;
      const change = `if [ -f "$HOME/.omp-qualify/agent/config.yml" ] && ! grep -q ${shellQuote(added)} ${shipped}; then ${edit}; fi`;
      const stub = stubOmp(
        name === "config"
          ? { config: `${change}; echo '{}'` }
          : { models: `${change}; echo '{"models":[]}'` },
      );
      const run = qualify(stub, ["--checks", name], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, summary, code);
      expect(readFileSync(join(copy, "SoT", ".omp", "config.yml"), "utf8")).toContain(added);
      expect(JSON.stringify(check(run, name))).not.toContain(added);
    });

    it("reports a missing shipped file as INVALID catalog", () => {
      const copy = checkoutCopy({ "SoT/.omp/models.yml": null });
      const run = qualify(stubOmp({}), ["--checks", "catalog"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID catalog", 1);
      expect(check(run, "catalog")["reason"]).toMatch(/models\.yml/);
    });

    /** The parts of the shipped `config.yml` that the selector cases change. */
    interface ShippedConfig {
      modelRoles: Record<string, unknown>;
      retry: Record<string, unknown> & { fallbackChains: unknown };
    }

    /** The text of the shipped `config.yml` of the checkout after `change`. */
    function shippedConfig(change: (config: ShippedConfig) => void): string {
      const config: ShippedConfig = parse(
        readFileSync(join(REPO_DIR, "SoT", ".omp", "config.yml"), "utf8"),
      );
      change(config);
      return stringify(config);
    }

    /** The `catalog` check of a checkout copy whose shipped `config.yml` is `config`, with its stub omp. */
    function catalogWith(config: string): { run: Run; stub: string } {
      const copy = checkoutCopy({ "SoT/.omp/config.yml": config });
      const stub = stubOmp({});
      const run = qualify(stub, ["--checks", "catalog"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      return { run, stub };
    }

    it.each<[string, string, (config: ShippedConfig) => void]>([
      [
        "string chain",
        "retry.fallbackChains.default",
        (config) => {
          config.retry.fallbackChains = { default: "openai-codex/gpt-6.2-sol:high" };
        },
      ],
      [
        "number entry",
        "retry.fallbackChains.default[0]",
        (config) => {
          config.retry.fallbackChains = { default: [5] };
        },
      ],
      [
        "list of chains",
        "retry.fallbackChains",
        (config) => {
          config.retry.fallbackChains = [["openai-codex/gpt-6.2-sol:high"]];
        },
      ],
      [
        "number role",
        "modelRoles.default",
        (config) => {
          config.modelRoles["default"] = 5;
        },
      ],
      [
        "role without provider",
        "modelRoles.default",
        (config) => {
          config.modelRoles["default"] = "claude-opus-5-5";
        },
      ],
    ])("rejects a malformed selector list: %s", (_, path, change) => {
      const { run, stub } = catalogWith(shippedConfig(change));
      expectSummary(run, "INVALID catalog", 1);
      const prefix = `the shipped config.yml has a malformed ${path}: `;
      expect(String(check(run, "catalog")["reason"]).slice(0, prefix.length)).toBe(prefix);
      expect(ompCalls(stub).filter((call) => call.startsWith("models"))).toEqual([]);
    });

    it.each(["@smol", "x/y:inherit", "x/y,z/w", "openrouter/google/*"])(
      "reports an unsupported selector: %s",
      (selector) => {
        // The pinned alias forms, padded as a quoted YAML value can be: the gate trims each value once and reports
        // the trimmed form.
        const aliases = ["*", " pi/smol ", " @smol ", "x/y:inherit "];
        const { run } = catalogWith(
          shippedConfig((config) => {
            config.modelRoles["default"] = selector;
            config.retry.fallbackChains = {
              ...Object(config.retry.fallbackChains),
              zzAliases: aliases,
            };
          }),
        );
        const unsupported = new Set([selector, ...aliases.map((alias) => alias.trim())]);
        expect(run.lines).toContainEqual(
          expect.stringMatching(
            new RegExp(`^UNAVAILABLE catalog .*\\bunsupported=${String(unsupported.size)}(?: |$)`),
          ),
        );
        expect(run.code).toBe(3);
        for (const each of unsupported)
          expect(selectorResults(run)[each]?.status).toBe("unsupported");
      },
    );

    it.each([
      ["linked rule file", "rules", "is a symbolic link"],
      ["linked package.json", "discovery", "is a symbolic link"],
      ["manifest entry outside", "discovery", "resolves outside the plugin folder"],
      [
        "manifest folder entry",
        "discovery",
        "is a folder, which omp expands into files the gate does not check",
      ],
      ["manifest absolute entry", "discovery", "is an absolute path"],
    ] as const)("refuses plugin input outside the folder: %s", (name, checkName, problem) => {
      const copy = checkoutCopy({});
      const plugin = join(copy, "SoT", ".omp", "plugin");
      const manifest = join(plugin, "package.json");
      const addEntry = (entry: string): void => {
        const value: { omp: { extensions: string[] } } = JSON.parse(readFileSync(manifest, "utf8"));
        value.omp.extensions.push(entry);
        writeFileSync(manifest, JSON.stringify(value, null, 2));
      };
      if (name === "linked rule file") {
        const rule = join(plugin, "rules", "file-removal.md");
        renameSync(rule, join(copy, "file-removal.md"));
        symlinkSync(join(copy, "file-removal.md"), rule);
      } else if (name === "linked package.json") {
        renameSync(manifest, join(copy, "plugin-package.json"));
        symlinkSync(join(copy, "plugin-package.json"), manifest);
      } else if (name === "manifest entry outside") addEntry("../../../../outside.ts");
      else if (name === "manifest folder entry") {
        mkdirSync(join(plugin, "nested"));
        writeFileSync(
          join(plugin, "nested", "package.json"),
          JSON.stringify({ omp: { extensions: ["../../../../outside.ts"] } }),
        );
        addEntry("./nested");
      } else addEntry(realpathSync(join(plugin, "extensions", "hygiene.ts")));
      const stub = stubOmp({});
      const run = qualify(stub, ["--checks", checkName], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, `INVALID ${checkName}`, 1);
      expect(check(run, checkName)["reason"]).toContain(problem);
      expect(ompCalls(stub)).toEqual(["--version"]);
    });

    it.each([
      ["unset", "omp-qualify.ts"],
      ["empty", "omp-qualify.ts"],
      ["unset", "omp-smoke.ts"],
      ["empty", "omp-smoke.ts"],
    ] as const)("stops without PATH: %s, %s", (state, program) => {
      // Without the refusal, the checkout launcher would find this Bun in the HOME and make folders.
      const pathHome = mkdtempSync(join(root, "no-path-home-"));
      mkdirSync(join(pathHome, ".bun", "bin"), { recursive: true });
      symlinkSync(BUN_RUNTIME, join(pathHome, ".bun", "bin", "bun"));
      const pathTmp = mkdtempSync(join(temporary, "no-path-"));
      const argv =
        program === "omp-qualify.ts"
          ? [SCRIPT, "--omp", stubOmp({}), "--omp-version", "9.9.9", "--checks", "config"]
          : [
              join(REPO_DIR, ".agents", "skills", "verify", "scripts", "omp-smoke.ts"),
              "--repo",
              REPO_DIR,
              "--omp",
              stubOmp({}),
            ];
      const result = spawnSync(BUN_RUNTIME, argv, {
        cwd: REPO_DIR,
        encoding: "utf8",
        env: { HOME: pathHome, TMPDIR: pathTmp, ...(state === "empty" ? { PATH: "" } : {}) },
        timeout: CASE_TIMEOUT_MS,
      });
      expect(result.stdout.trim()).toBe(
        program === "omp-qualify.ts"
          ? "omp-qualify.ts needs PATH: run it from a shell that sets PATH"
          : "FAIL omp-smoke.ts needs PATH: run it from a shell that sets PATH",
      );
      expect(result.status).toBe(2);
      const scratchRootDir = join(pathHome, ".cache", "docks-kit", "scratch");
      expect(existsSync(scratchRootDir) ? readdirSync(scratchRootDir) : []).toEqual([]);
      expect(readdirSync(pathTmp)).toEqual([]);
    });

    it("keeps the home when a process outlives its program in the group", () => {
      stubCount += 1;
      const terms = join(root, `group-terms-${String(stubCount)}.txt`);
      const homes = join(root, `group-homes-${String(stubCount)}.txt`);
      const heldPids = join(root, `group-held-${String(stubCount)}.txt`);
      writeFileSync(terms, "");
      const releaseFile = releaseAfterTest(heldPids);
      // A process in the group of `config list` without the run marker or the HOME, so the sweep finds nothing. It
      // ends at the release file of the test.
      const heldScript = `trap ${shellQuote(`echo term >> ${shellQuote(terms)}`)} TERM; ${waitForRelease(shellQuote(releaseFile))}`;
      const held = `env -i sh -c ${shellQuote(heldScript)} > /dev/null 2>&1 & echo $! >> ${shellQuote(heldPids)};`;
      const run = qualify(
        stubOmp({
          config: `echo "$HOME" >> ${shellQuote(homes)}; ${held} echo '{}'`,
        }),
        ["--checks", "config"],
      );
      const [homeDir] = fileLines(homes);
      expect(homeDir).toBeDefined();
      const folder = dirname(homeDir!);
      removeAfterTest(() => [folder]);
      expectSummary(run, "INVALID config", 1);
      expect(JSON.stringify(check(run, "config"))).toContain(
        "config list --json: the process group still had a process after its program ended; the gate sent no signal",
      );
      const details = check(run, "config")["details"];
      const release = details !== undefined && isObject(details) ? details["release"] : undefined;
      expect(
        (Array.isArray(release) ? release : []).flatMap((problem) =>
          isObject(problem) && typeof problem["kept"] === "string" ? [problem["folder"]] : [],
        ),
      ).toEqual([folder]);
      expect(existsSync(folder)).toBe(true);
      expect(readFileSync(terms, "utf8")).toBe("");
    });

    it("reports both folders when the V6 driver is killed before its cleanup", () => {
      const records = join(root, "killed-driver-records.txt");
      const folders = (): string[] =>
        driverRecords(records).flatMap((record) => [record.scratch, record.registry]);
      removeAfterTest(folders);
      const release = releaseAfterTest();
      // The stub driver ignores SIGTERM until the gate sends SIGKILL; it also ends at the release file of the test,
      // at the latest after 60 s.
      const copy = smokeCopy(
        { deadline: "2_000", grace: "1_000" },
        stubDriver(records, [
          'process.on("SIGTERM", () => undefined);',
          `setInterval(() => { if (existsSync(${JSON.stringify(release)})) process.exit(0); }, 100);`,
          "setTimeout(() => process.exit(0), 60_000);",
          "await new Promise(() => undefined);",
        ]),
      );
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      expect(
        smokeModes(run)
          .slice(0, 4)
          .map((mode) => [mode["status"], mode["exit"]]),
      ).toEqual([
        ["invalid", "timeout"],
        ["invalid", "timeout"],
        ["invalid", "timeout"],
        ["invalid", "timeout"],
      ]);
      expect(folders()).toHaveLength(8);
      expect([...presentLines(run)].sort()).toEqual(
        folders()
          .map((folder) => `present after driver exit ${folder}`)
          .sort(),
      );
      expect(folders().filter((folder) => !existsSync(folder))).toEqual([]);
    });

    it("makes the mode invalid when the V6 driver reports a partial removal", () => {
      const records = join(root, "partial-driver-records.txt");
      const scratches = (): string[] => driverRecords(records).map((record) => record.scratch);
      const snapshotFolder = (run: Run): string | undefined => {
        const details = check(run, "smoke")["details"];
        const snapshot =
          details !== undefined && isObject(details) ? details["snapshot"] : undefined;
        const folder =
          snapshot !== undefined && isObject(snapshot) ? snapshot["folder"] : undefined;
        return typeof folder === "string" ? folder : undefined;
      };
      removeAfterTest(scratches);
      // The load mode exits 143, as a driver does after its signal cleanup, without an outer timeout; the other modes
      // exit 3. Neither status attests a complete cleanup, so the gate keeps the plugin snapshot.
      const copy = smokeCopy(
        { deadline: "60_000" },
        stubDriver(records, [
          'writeFileSync(`${scratch}/kept.txt`, "kept\\n");',
          'spawnSync(`${values.repo}/docks-kit`, ["scratch", "remove", registry]);',
          "console.log(`cleanup: removed ${registry}`);",
          "console.log(`cleanup: unconfirmed ${scratch}: timed out`);",
          'process.exit(mode === "load" ? 143 : 3);',
        ]),
      );
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      const kept = snapshotFolder(run);
      removeAfterTest(() => (kept === undefined ? [] : [kept]));
      expectSummary(run, "INVALID smoke", 1);
      expect(
        smokeModes(run)
          .slice(0, 4)
          .map((mode) => [mode["status"], mode["exit"]]),
      ).toEqual([
        ["invalid", 143],
        ["invalid", 3],
        ["invalid", 3],
        ["invalid", 3],
      ]);
      expect(check(run, "smoke")["reason"]).toBe(
        `could not release the plugin snapshot folder ${String(kept)}`,
      );
      expect(JSON.stringify(check(run, "smoke")["details"])).toContain(
        "the driver of the load mode ended with 143, which does not attest a complete cleanup",
      );
      expect(kept !== undefined && existsSync(join(kept, "plugin", "package.json"))).toBe(true);
      expect(scratches()).toHaveLength(4);
      expect([...presentLines(run)].sort()).toEqual(
        scratches()
          .map((folder) => `present after driver exit ${folder}`)
          .sort(),
      );
      for (const record of driverRecords(records)) {
        expect(existsSync(record.registry)).toBe(false);
        expect(readFileSync(join(record.scratch, "kept.txt"), "utf8")).toBe("kept\n");
      }
    });

    it("reports a mismatch after a complete driver cleanup", () => {
      const records = join(root, "mismatch-driver-records.txt");
      const copy = smokeCopy(
        { deadline: "60_000" },
        stubDriver(records, ['console.log("FAIL stub-check: a scripted mismatch");', "code = 1;"]),
      );
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "MISMATCH smoke", 1);
      expect(
        smokeModes(run)
          .slice(0, 4)
          .map((mode) => mode["status"]),
      ).toEqual(["mismatch", "mismatch", "mismatch", "mismatch"]);
      expect(presentLines(run)).toEqual([]);
      expect(
        driverRecords(records)
          .flatMap((record) => [record.scratch, record.registry])
          .filter(existsSync),
      ).toEqual([]);
    });

    it("makes no registry folder when the scratch folder of a smoke mode cannot be made", () => {
      const tmp = realpathSync(mkdtempSync(join(temporary, "no-scratch-")));
      const calls = join(root, "no-scratch-launcher.txt");
      const copy = smokeCopy(
        { deadline: "60_000" },
        stubDriver(join(root, "no-scratch-records.txt")),
      );
      wrapLauncher(copy, [
        `printf '%s\\n' "$*" >> ${shellQuote(calls)}`,
        `if [ "$1 $2 $3" = "scratch new omp-smoke" ]; then echo 'launcher stub: refused' >&2; exit 1; fi`,
      ]);
      const run = qualify(stubOmp({}), ["--checks", "smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        env: { TMPDIR: tmp },
      });
      expectSummary(run, "INVALID smoke", 1);
      const modes = smokeModes(run).slice(0, 4);
      expect(modes.map((mode) => mode["status"])).toEqual([
        "invalid",
        "invalid",
        "invalid",
        "invalid",
      ]);
      for (const mode of modes)
        expect(JSON.stringify(mode["provision"])).toContain("launcher stub: refused");
      expect(JSON.stringify(run.report)).not.toContain("dkt-");
      expect(readdirSync(tmp).filter((name) => name.startsWith("dkt-"))).toEqual([]);
      const scratchRootDir = join(home, ".cache", "docks-kit", "scratch");
      expect(readdirSync(scratchRootDir).filter((name) => name.startsWith("dkt-"))).toEqual([]);
      // The launcher removes only the home of the version check: no smoke mode made its folders, so the gate made no
      // plugin snapshot.
      const removals = fileLines(calls).filter((call) => call.startsWith("scratch remove "));
      expect(
        removals.map((call) =>
          basename(call.slice("scratch remove ".length)).replace(/-[^-]+$/, ""),
        ),
      ).toEqual(["omp-qualify-version"]);
    });

    it("on SIGINT during the setup of a smoke mode, starts no new setup call or driver, and releases the folders of the mode", async () => {
      const calls = join(root, "interrupted-snapshot-launcher.txt");
      const pids = join(root, "interrupted-snapshot-pids.txt");
      const reportPath = join(root, "interrupted-snapshot-report.json");
      const release = releaseAfterTest(pids);
      const copy = smokeCopy(
        { deadline: "60_000" },
        stubDriver(join(root, "interrupted-snapshot-records.txt")),
      );
      // The launcher records each call. The `scratch new` of the plugin snapshot, after the scratch folder and the
      // registry folder of the first mode exist, makes nothing and waits for the release file of the test.
      wrapLauncher(copy, [
        `printf '%s\\n' "$*" >> ${shellQuote(calls)}`,
        `if [ "$1 $2 $3" = "scratch new omp-qualify-plugin" ]; then echo $$ >> ${shellQuote(pids)}; ${waitForRelease(shellQuote(release))}; exit 1; fi`,
      ]);
      const run = await interruptWhen({
        omp: stubOmp({}),
        extra: ["--checks", "smoke", "--no-talk"],
        version: "9.9.9",
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        reportPath,
        ready: () => fileLines(pids).length >= 1,
      });
      expect(run.code).toBe(130);
      const lines = fileLines(calls);
      const snapshotCall = lines.indexOf("scratch new omp-qualify-plugin");
      expect(snapshotCall).toBeGreaterThan(0);
      // After the signal no setup call starts; the only launcher calls are the removals of the release.
      expect(
        lines.slice(snapshotCall + 1).filter((call) => !call.startsWith("scratch remove ")),
      ).toEqual([]);
      expect(lines.filter((call) => call.startsWith("scratch new "))).toEqual([
        "scratch new omp-qualify-version",
        "scratch new omp-smoke",
        "scratch new omp-qualify-plugin",
      ]);
      // The scratch folder and the registry folder of the mode went through the release: removed after the sweep.
      const removed = lines
        .slice(snapshotCall + 1)
        .map((call) => call.slice("scratch remove ".length));
      expect(removed.map((path) => basename(path).replace(/-[^-]+$/, "")).sort()).toEqual([
        "dkt",
        "omp-smoke",
      ]);
      expect(removed.filter((path) => existsSync(path))).toEqual([]);
      const report = parseJson(readFileSync(reportPath, "utf8"));
      const heldCall = {
        held: "it was in flight when the run was interrupted",
        runner: expect.stringContaining("stopped by its caller"),
      };
      expect(report).toMatchObject({
        exitCode: 130,
        interrupted: {
          signal: "SIGINT",
          problems: [
            {
              call: "scratch new omp-qualify-plugin",
              ...heldCall,
              folder: "not known: the call printed no folder path",
            },
          ],
        },
        // The snapshot result keeps the output of the call, its runner failure, and its hold reason apart.
        checks: {
          smoke: {
            details: {
              snapshot: {
                reason: "./docks-kit scratch new failed for the plugin snapshot",
                details: { created: { exit: null, stdout: "", stderr: "", ...heldCall } },
              },
            },
          },
        },
      });

      // The signal comes at the start of the registry step of the first mode (a pause of the qualifier copy that
      // waits for a release file in a private folder of the test). The step then reads nothing: the qualifier never
      // starts the lookup of the removal roots (a probe in the copy of `scratch.ts` records each start) and makes no
      // registry folder, neither the snapshot launcher call nor the driver starts, and the scratch folder of the mode
      // goes through the release.
      const pausedCalls = join(root, "interrupted-registry-launcher.txt");
      const pausedRecords = join(root, "interrupted-registry-records.txt");
      const pausedReport = join(root, "interrupted-registry-report.json");
      const pauseDir = join(root, "interrupted-registry-pause");
      mkdirSync(pauseDir, { mode: 0o700 });
      // Each registry folder lies in the temporary root or the kit scratch root, so a new `dkt-` entry in either one
      // shows a registry step that ran.
      const registryEntries = (): string[] =>
        [temporary, join(home, ".cache", "docks-kit", "scratch")].flatMap((dir) =>
          existsSync(dir)
            ? readdirSync(dir)
                .filter((name) => name.startsWith("dkt-"))
                .map((name) => join(dir, name))
            : [],
        );
      const registriesBefore = new Set(registryEntries());
      const rootsProbe = join(root, "interrupted-registry-roots.txt");
      const pausedCopy = smokeCopy(
        { deadline: "60_000", registryPause: pauseDir, rootsProbe },
        stubDriver(pausedRecords),
      );
      wrapLauncher(pausedCopy, [`printf '%s\\n' "$*" >> ${shellQuote(pausedCalls)}`]);
      const paused = await interruptWhen({
        omp: stubOmp({}),
        extra: ["--checks", "smoke", "--no-talk"],
        version: "9.9.9",
        script: join(pausedCopy, "cli", "scripts", "omp-qualify.ts"),
        reportPath: pausedReport,
        ready: () => existsSync(join(pauseDir, "paused")),
        afterInterrupt: () => writeFileSync(join(pauseDir, "release"), "", { flag: "wx" }),
      });
      expect(paused.code).toBe(130);
      const pausedLines = fileLines(pausedCalls);
      expect(pausedLines.filter((call) => call.startsWith("scratch new "))).toEqual([
        "scratch new omp-qualify-version",
        "scratch new omp-smoke",
      ]);
      expect(existsSync(pausedRecords)).toBe(false);
      const pausedRemoved = pausedLines
        .slice(pausedLines.indexOf("scratch new omp-smoke") + 1)
        .map((call) => call.slice("scratch remove ".length));
      // Only the scratch folder of the mode is released: the registry step made no folder.
      expect(pausedRemoved.map((path) => basename(path).replace(/-[^-]+$/, ""))).toEqual([
        "omp-smoke",
      ]);
      expect(registryEntries().filter((path) => !registriesBefore.has(path))).toEqual([]);
      // The launcher runs of the copy start the lookup too, which shows the probe works; the qualifier never did.
      expect(fileLines(rootsProbe).length).toBeGreaterThan(0);
      expect(fileLines(rootsProbe).filter((script) => script.endsWith("omp-qualify.ts"))).toEqual(
        [],
      );
      expect(pausedRemoved.filter((path) => existsSync(path))).toEqual([]);
      expect(parseJson(readFileSync(pausedReport, "utf8"))).toMatchObject({
        exitCode: 130,
        interrupted: { signal: "SIGINT", problems: [] },
        checks: {
          smoke: {
            details: {
              modes: [
                { mode: "load", provision: "the run was interrupted before the driver started" },
              ],
            },
          },
        },
      });
    });

    /**
     * Launcher wrapper lines that make the folder of each `scratch new <label>` of `labels` with the real launcher of
     * `copy`, remove it again, and print `gone-stdout` and its path, and `gone-stderr` on standard error: the call
     * exits 0, but the folder is gone when the caller resumes.
     */
    function goneFolderLines(copy: string, labels: readonly string[]): string[] {
      const real = shellQuote(join(copy, "docks-kit.real"));
      const cases = labels.map((label) => `"scratch new ${label}"`).join("|");
      return [
        `case "$1 $2 $3" in ${cases})`,
        `  out=$(${real} "$@") || exit $?`,
        `  rmdir "$(printf '%s\\n' "$out" | tail -n 1)"`,
        "  echo gone-stdout",
        `  printf '%s\\n' "$out"`,
        "  echo gone-stderr >&2",
        "  exit 0 ;;",
        "esac",
      ];
    }

    /**
     * Asserts that `reason` reports a folder that a `goneFolderLines` call printed as unusable, after `prefix` (a
     * pattern), and that `launcher` keeps that call apart: exit 0, `gone-stdout` and the folder on standard output,
     * and `gone-stderr` on standard error.
     */
    function expectGoneFolder(reason: unknown, prefix: string, launcher: unknown): void {
      const folder = String(reason).match(
        new RegExp(`^${prefix} cannot be used: (/.*) does not exist$`),
      )?.[1];
      expect(folder, String(reason)).toBeDefined();
      expect(launcher).toEqual({
        exit: 0,
        stdout: `gone-stdout\n${String(folder)}\n`,
        stderr: "gone-stderr\n",
      });
    }

    /** The `dkt-` entries of the temporary root `tmp` and of the kit scratch root. */
    function registryFolders(tmp: string): string[] {
      return [tmp, join(home, ".cache", "docks-kit", "scratch")].flatMap((dir) =>
        existsSync(dir)
          ? readdirSync(dir)
              .filter((name) => name.startsWith("dkt-"))
              .map((name) => join(dir, name))
          : [],
      );
    }

    it("makes no home and no registry folder when a printed scratch folder is gone before provisioning resumes", () => {
      const tmp = realpathSync(mkdtempSync(join(temporary, "gone-scratch-")));
      const calls = join(root, "gone-scratch-launcher.txt");
      const records = join(root, "gone-scratch-records.txt");
      const copy = smokeCopy({ deadline: "60_000" }, stubDriver(records));
      wrapLauncher(copy, [
        `printf '%s\\n' "$*" >> ${shellQuote(calls)}`,
        ...goneFolderLines(copy, ["omp-qualify-config", "omp-smoke"]),
      ]);
      const before = new Set(registryFolders(tmp));
      const run = qualify(stubOmp({}), ["--checks", "config,smoke", "--no-talk"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        env: { TMPDIR: tmp },
      });
      expectSummary(run, "INVALID config", 1);
      expectSummary(run, "INVALID smoke", 1);
      // The home of the config check is not set up: the bounded check of the printed folder fails first.
      const config = check(run, "config");
      const configDetails = config["details"];
      expectGoneFolder(
        config["reason"],
        "the folder that \\./docks-kit scratch new printed",
        configDetails !== undefined && isObject(configDetails)
          ? configDetails["launcher"]
          : undefined,
      );
      const modes = smokeModes(run).filter((mode) => mode["status"] !== "unavailable");
      expect(modes.length).toBeGreaterThan(0);
      for (const mode of modes) {
        expect(mode["status"]).toBe("invalid");
        expectGoneFolder(
          mode["provision"],
          "the folder that \\./docks-kit scratch new printed",
          mode["launcher"],
        );
      }
      // No mode made a registry folder or started its driver, and no folder was left to remove but the version home.
      expect(registryFolders(tmp).filter((path) => !before.has(path))).toEqual([]);
      expect(existsSync(records)).toBe(false);
      const removals = fileLines(calls).filter((call) => call.startsWith("scratch remove "));
      expect(
        removals.map((call) =>
          basename(call.slice("scratch remove ".length)).replace(/-[^-]+$/, ""),
        ),
      ).toEqual(["omp-qualify-version"]);
    });

    it("reports a gone plugin snapshot folder as a folder check failure with the exit and output of scratch new", () => {
      const records = join(root, "gone-plugin-records.txt");
      const copy = smokeCopy({ deadline: "60_000", modes: ["load"] }, stubDriver(records));
      wrapLauncher(copy, goneFolderLines(copy, ["omp-qualify-plugin"]));
      const run = qualify(stubOmp({}), ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      const details = check(run, "smoke")["details"];
      const snapshot = details !== undefined && isObject(details) ? details["snapshot"] : undefined;
      const snapshotDetails =
        snapshot !== undefined && isObject(snapshot) ? snapshot["details"] : undefined;
      expectGoneFolder(
        snapshot !== undefined && isObject(snapshot) ? snapshot["reason"] : undefined,
        "the plugin snapshot folder that \\./docks-kit scratch new printed",
        snapshotDetails !== undefined && isObject(snapshotDetails)
          ? snapshotDetails["launcher"]
          : undefined,
      );
      // The driver did not start.
      expect(existsSync(records)).toBe(false);
    });

    it("keeps the reason and the launcher record of a refused home folder when its release fails too", () => {
      const refused = join(root, "refused-home-paths.txt");
      // The printed folder becomes a file, which the folder check refuses and the test removes afterwards.
      onTestFinished(() => {
        for (const path of fileLines(refused)) rmSync(path, { force: true });
      });
      const copy = checkoutCopy({});
      const real = shellQuote(join(copy, "docks-kit.real"));
      wrapLauncher(copy, [
        `case "$1 $2 $3" in "scratch new omp-qualify-config")`,
        `  out=$(${real} "$@") || exit $?`,
        `  path=$(printf '%s\\n' "$out" | tail -n 1)`,
        `  rmdir "$path" && : > "$path" || exit 1`,
        `  printf '%s\\n' "$path" >> ${shellQuote(refused)}`,
        `  printf '%s\\n' "$out"`,
        "  exit 0 ;;",
        "esac",
        `if [ "$1 $2" = "scratch remove" ] && grep -qxF -- "$3" ${shellQuote(refused)} 2>/dev/null; then`,
        "  echo remove refused >&2",
        "  exit 1",
        "fi",
      ]);
      const run = qualify(stubOmp({}), ["--checks", "config"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID config", 1);
      const [path] = fileLines(refused);
      expect(path).toBeDefined();
      const config = check(run, "config");
      expect(config["reason"]).toBe(
        `the folder that ./docks-kit scratch new printed cannot be used: ${String(path)} is not a directory`,
      );
      expect(config["details"]).toEqual({
        launcher: { exit: 0, stdout: `${String(path)}\n`, stderr: "" },
      });
      expect(config["release"]).toEqual([
        { folder: path, removal: { exit: 1, stdout: "", stderr: "remove refused\n" } },
      ]);
    });

    it("keeps the runner failure apart from the hold reason of a launcher group", () => {
      const pids = join(root, "held-launcher-pids.txt");
      const folders = join(root, "held-launcher-folders.txt");
      const release = releaseAfterTest(pids);
      removeAfterTest(() => fileLines(folders));
      // The runner waits for the process group of the call until its deadline, so a short one keeps the case fast.
      const qualifier = readFileSync(SCRIPT, "utf8");
      expect(qualifier).toContain("const LAUNCHER_TIMEOUT_MS = 30_000;");
      const copy = checkoutCopy({
        "cli/scripts/omp-qualify.ts": qualifier.replace(
          "const LAUNCHER_TIMEOUT_MS = 30_000;",
          "const LAUNCHER_TIMEOUT_MS = 8_000;",
        ),
      });
      // The `scratch new` of the config home leaves a process in its group that outlives it, and prints a folder.
      wrapLauncher(copy, [
        `case "$1 $2 $3" in "scratch new omp-qualify-config")`,
        `  env -i sh -c ${shellQuote(waitForRelease(shellQuote(release)))} > /dev/null 2>&1 &`,
        `  echo $! >> ${shellQuote(pids)}`,
        `  dir=$(mktemp -d ${shellQuote(join(root, "held-launcher-"))}XXXXXX) || exit 1`,
        `  printf '%s\\n' "$dir" >> ${shellQuote(folders)}`,
        `  printf '%s\\n' "$dir"`,
        "  exit 0 ;;",
        "esac",
      ]);
      const run = qualify(stubOmp({}), ["--checks", "config"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expect(check(run, "config")).toMatchObject({
        reason: "./docks-kit scratch new failed",
        details: {
          exit: null,
          runner: "the process group was not confirmed empty after its program ended",
          held: "its process group was not confirmed empty",
        },
      });
    });

    it("stops the standalone V6 driver before its registry folder when its printed scratch folder is gone", () => {
      const tmp = realpathSync(mkdtempSync(join(temporary, "gone-standalone-")));
      const copy = checkoutCopy({});
      wrapLauncher(copy, goneFolderLines(copy, ["omp-smoke"]));
      const result = spawnSync(
        BUN_RUNTIME,
        [
          join(copy, ".agents", "skills", "verify", "scripts", "omp-smoke.ts"),
          "hooks",
          "--repo",
          copy,
          "--omp",
          stubOmp({}),
        ],
        {
          encoding: "utf8",
          env: { ...process.env, HOME: home, TMPDIR: tmp },
          timeout: CASE_TIMEOUT_MS,
        },
      );
      expect(result.stdout).toMatch(
        /^FAIL .*the scratch folder cannot be used: .* does not exist$/m,
      );
      expect(result.status).not.toBe(0);
      expect(registryFolders(tmp)).toEqual([]);
    });

    it("starts no further removal of a release when the lookup before its first removal stalls", () => {
      const calls = join(root, "stalled-release-launcher.txt");
      const marker = join(root, "stalled-release-marker");
      let kept: string[] = [];
      removeAfterTest(() => kept);
      // Once the plugin snapshot fails, the mode releases its scratch and registry folders; the lookup of the
      // scratch folder in the qualifier then never settles.
      const copy = smokeCopy(
        {
          deadline: "60_000",
          modes: ["load"],
          stallLookup: { program: "omp-qualify.ts", marker, fragment: `${sep}omp-smoke-` },
        },
        stubDriver(join(root, "stalled-release-records.txt")),
      );
      wrapLauncher(copy, [
        `printf '%s\\n' "$*" >> ${shellQuote(calls)}`,
        `if [ "$1 $2 $3" = "scratch new omp-qualify-plugin" ]; then : > ${shellQuote(marker)}; exit 1; fi`,
      ]);
      const run = qualify(stubOmp({}), ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      const [load] = smokeModes(run);
      const release = load?.["release"];
      const problems = Array.isArray(release) ? release.filter(isObject) : [];
      kept = problems.flatMap((problem) =>
        typeof problem["folder"] === "string" ? [problem["folder"]] : [],
      );
      expect(kept.map((path) => basename(path).replace(/-[^-]+$/, ""))).toEqual([
        "omp-smoke",
        "dkt",
      ]);
      expect(problems.map((problem) => problem["kept"])).toEqual([
        "the folder cannot be looked up (the lookup did not end by its cutoff)",
        "an earlier lookup of the release did not end in time",
      ]);
      // Neither folder of the mode reached the launcher, and both stay.
      const removals = fileLines(calls).filter((call) => call.startsWith("scratch remove "));
      expect(removals.filter((call) => kept.some((path) => call.endsWith(path)))).toEqual([]);
      expect(kept.filter(existsSync)).toEqual(kept);
    });

    it("starts no removal of the registry folder when the lookup after the scratch removal of the V6 driver stalls", () => {
      const records = join(root, "stalled-driver-omp.txt");
      const calls = join(root, "stalled-driver-launcher.txt");
      const folders = (): string[] => [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ];
      removeAfterTest(folders);
      // The real V6 driver in the load mode; once omp ran, its lookup of the scratch folder never settles.
      const copy = smokeCopy({
        modes: ["load"],
        stallLookup: { program: "omp-smoke.ts", marker: records, fragment: `${sep}omp-smoke-` },
      });
      wrapLauncher(copy, [`printf '%s\\n' "$*" >> ${shellQuote(calls)}`]);
      const run = qualify(recordingOmp(records), ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID smoke", 1);
      const [load] = smokeModes(run);
      expect(load?.["exit"]).toBe(3);
      const recorded = recordedFolders(records)[0];
      expect(recorded).toBeDefined();
      if (recorded === undefined) return;
      const stdout = String(load?.["stdout"] ?? "");
      expect(stdout).toContain(
        `cleanup: unconfirmed ${recorded.scratch}: the folder cannot be looked up (the lookup did not end by its cutoff)\n`,
      );
      expect(stdout).toContain(
        `cleanup: retained ${recorded.registry}: the removal of ${recorded.scratch} did not complete\n`,
      );
      expect(stdout).toContain(
        `FAIL registry-removed: the registry folder ${recorded.registry} is not confirmed gone`,
      );
      // The scratch removal ran; the registry removal never started, and the registry folder stays.
      const removals = fileLines(calls).filter((call) => call.startsWith("scratch remove "));
      expect(removals).toContain(`scratch remove ${recorded.scratch}`);
      expect(removals).not.toContain(`scratch remove ${recorded.registry}`);
      expect(existsSync(recorded.registry)).toBe(true);
    });

    it("reads the registry removal of its slot and starts no second lookup of the registry folder", () => {
      const records = join(root, "slot-registry-omp.txt");
      removeAfterTest(() => [
        ...new Set(recordedFolders(records).flatMap((record) => [record.scratch, record.registry])),
      ]);
      // The real V6 driver in the load mode; once omp ran, the first lookup of the registry folder runs, and each
      // later one never settles.
      const copy = smokeCopy({
        modes: ["load"],
        stallLookup: {
          program: "omp-smoke.ts",
          marker: records,
          fragment: `${sep}dkt-`,
          settled: 1,
        },
      });
      const run = qualify(recordingOmp(records), ["--checks", "smoke"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      const [load] = smokeModes(run);
      const recorded = recordedFolders(records)[0];
      expect(recorded).toBeDefined();
      if (recorded === undefined) return;
      const stdout = String(load?.["stdout"] ?? "");
      expect(stdout).toContain(`cleanup: removed ${recorded.registry}\n`);
      expect(stdout).toMatch(/^ok registry-removed(?::|$)/m);
      expect(fileLines(`${records}.lookups`)).toEqual([recorded.registry]);
    });
  },
);
