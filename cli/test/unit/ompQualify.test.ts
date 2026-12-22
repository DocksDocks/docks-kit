/**
 * `cli/scripts/omp-qualify.ts` on stub `omp` executables: each broken output must give its named result and exit
 * code, and no broken check may print `PASS`. The stubs are POSIX shell scripts in a temporary folder of the test;
 * each stub logs its own calls, so a case can assert which omp commands ran. The command runs with HOME set to that
 * folder, so the scratch folders that the checkout launcher makes for each check stay out of the real home. No case
 * needs an installed omp, the network, or a credential.
 *
 * The command and the checkout launcher are POSIX-only: on Windows the command exits 2 with the line
 * `omp-qualify.ts runs on Linux and macOS only`, and that is the only case that runs there.
 *
 * Each qualification file needs a private home and a separate, short temporary root. Scratch removal rejects
 * a parent folder that another user can change or a temporary root that contains HOME.
 * On macOS a socket path must fit in 103 bytes.
 * The parallel gate starts two launchers per check and can take tens of seconds per case. Keep the 120 s limit.
 * Cleanup of 58,000 entries exceeded the default hook limit on a release runner. Allow 60 s (plan #396, E9).
 *
 * The qualifier runs its own scans without a marker. The version stub has a home marker. The driver and its
 * descendants share a smoke marker. The qualifier scans the version home and the plugin snapshot, not folders
 * the driver removed. The snapshot must populate read-only folders before applying modes.
 * A daemon that stops the wrong unit cannot release either folder. Detached sleepers ignore SIGTERM and have
 * a separate HOME, so only the run marker identifies them. Use the release file, never a recorded pid, to end them.
 * The release wait also has a 60 s limit. The real driver needs time after SIGTERM to clean up its folders.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { basename, delimiter, dirname, join, sep } from "node:path";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";

import { isObject, parseJson } from "../../src/engine-native/jq";
import {
  shellQuote,
  writeLauncherScript,
} from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { gitEnv } from "../lib/gitFixture";
import { REPO_DIR } from "../lib/goldenResources";
import {
  WINDOWS,
  SCRIPT,
  PLATFORM_LINE,
  CASE_TIMEOUT_MS,
  check,
  copyCheckoutTree,
  createQualifyFixture,
  driverRecords,
  expectDriverSignals,
  expectEmptyAttribution,
  expectSummary,
  fileLines,
  ompCalls,
  presentLines,
  processGone,
  processLive,
  recordedFolders,
  replaceOnce,
  smokeModes,
  smokeStdout,
  stubDriver,
  waitForRelease,
  type Run,
} from "../lib/ompQualify";
import { CASES, shellCalls } from "../lib/ompTriggerCases";
import { TRIGGER_RULE_NAMES, toolArgumentText, type TriggerToolCall } from "../lib/ompTriggerRules";

const {
  prepareFolders,
  writeExecutable,
  stubOmp,
  qualify,
  releaseAfterTest,
  checkoutCopy,
  removeAfterTest,
  smokeCopy,
  hangingOmp,
  recordingOmp,
  hangingRecords,
} = createQualifyFixture();
let root: string;
let home: string;
let temporary: string;

beforeAll(() => {
  ({ root, home, temporary } = prepareFolders());
});

let stubCount = 0;

/** The `ttsr test` processes that run at a time in the command (`RULE_PARALLELISM`). */
const RULE_PARALLELISM = 8;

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
      const copy = checkoutCopy({ "SoT/.omp/config.yml": "zz: 1\n" });
      const run = qualify(
        stubOmp({ config: `echo '{"zz":{"type":"number","value":1}}'` }),
        ["--checks", "config"],
        "9.9.9",
        { reportPath, script: join(copy, "cli", "scripts", "omp-qualify.ts") },
      );
      expect(run.lines).toContainEqual(expect.stringMatching(/^PASS config(?: |$)/));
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
        expect(existsSync(kept[0])).toBe(true);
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
        expect(existsSync(kept[0])).toBe(true);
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
      expect(written[0].registry.startsWith(`${tmp}${sep}`)).toBe(true);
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
      expectEmptyAttribution(load);
      expect([load?.["status"], load?.["exit"], load?.["present"] ?? null]).toEqual([
        "mismatch",
        1,
        null,
      ]);
      const registries = [...new Set(recordedFolders(records).map((record) => record.registry))];
      expect(registries).toHaveLength(1);
      const registry = registries[0];
      // The registry lies in the first root after the excluded temporary root that can hold it.
      expect(registry.startsWith(`${tmp}${sep}`)).toBe(false);
      expect(basename(registry)).toMatch(/^dkt-/);
      expect([
        realpathSync("/tmp"),
        realpathSync("/var/tmp"),
        join(home, ".cache", "docks-kit", "scratch"),
      ]).toContain(dirname(registry));
      const stdout = smokeStdout(load);
      expect(folders()).toHaveLength(2);
      for (const folder of folders()) expect(stdout).toContain(`cleanup: removed ${folder}\n`);
      expect(folders().filter(existsSync)).toEqual([]);
    });

    it("reads one shipped snapshot", () => {
      const copy = checkoutCopy({});
      const shipped = shellQuote(join(copy, "SoT", ".omp", "config.yml"));
      const change = `if [ -f "$HOME/.omp-qualify/agent/config.yml" ] && ! grep -q zzSnapshot ${shipped}; then printf 'zzSnapshot: 1\\n' >> ${shipped}; fi`;
      const run = qualify(
        stubOmp({ config: `${change}; echo '{}'` }),
        ["--checks", "config"],
        "9.9.9",
        {
          script: join(copy, "cli", "scripts", "omp-qualify.ts"),
        },
      );
      expectSummary(run, "MISMATCH config", 1);
      expect(readFileSync(join(copy, "SoT", ".omp", "config.yml"), "utf8")).toContain("zzSnapshot");
      expect(JSON.stringify(check(run, "config"))).not.toContain("zzSnapshot");
    });

    it("reports a missing shipped file as INVALID config", () => {
      const copy = checkoutCopy({ "SoT/.omp/models.yml": null });
      const run = qualify(stubOmp({}), ["--checks", "config"], "9.9.9", {
        script: join(copy, "cli", "scripts", "omp-qualify.ts"),
      });
      expectSummary(run, "INVALID config", 1);
      expect(check(run, "config")["reason"]).toMatch(/models\.yml/);
    });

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
      const folder = dirname(homeDir);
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
      expectDriverSignals(run, "SIGTERM and SIGKILL");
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
        `the folder that ./docks-kit scratch new printed cannot be used: ${path} is not a directory`,
      );
      expect(config["details"]).toEqual({
        launcher: { exit: 0, stdout: `${path}\n`, stderr: "" },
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
      const copy = checkoutCopy({
        "cli/scripts/omp-qualify.ts": replaceOnce(
          qualifier,
          "const LAUNCHER_TIMEOUT_MS = 30_000;",
          () => "const LAUNCHER_TIMEOUT_MS = 8_000;",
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
      expectEmptyAttribution(load);
      expect(load?.["exit"]).toBe(3);
      const recorded = recordedFolders(records)[0];
      expect(recorded).toBeDefined();
      if (recorded === undefined) return;
      const stdout = smokeStdout(load);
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
      expectSummary(run, "MISMATCH smoke", 1);
      const [load] = smokeModes(run);
      expectEmptyAttribution(load);
      expect(load).toMatchObject({ status: "mismatch", exit: 1 });
      const recorded = recordedFolders(records)[0];
      expect(recorded).toBeDefined();
      if (recorded === undefined) return;
      const stdout = smokeStdout(load);
      expect(stdout).toContain(`cleanup: removed ${recorded.registry}\n`);
      expect(stdout).toMatch(/^ok registry-removed(?::|$)/m);
      expect(fileLines(`${records}.lookups`)).toEqual([recorded.registry]);
    });

    it("isolates checkoutCopy mutations, chmod calls, and normalized replacement keys from the real workspace checkout", () => {
      const realConfig = join(REPO_DIR, "SoT", ".omp", "config.yml");
      const realExtensions = join(REPO_DIR, "SoT", ".omp", "plugin", "extensions");
      const realLauncher = join(REPO_DIR, "docks-kit");
      const realQualifier = join(REPO_DIR, "cli", "scripts", "omp-qualify.ts");
      const realPackage = join(REPO_DIR, "package.json");
      const fixtureOnlyRel = `checkout-copy-fixture-only-${String(process.pid)}.txt`;
      const realFixtureOnly = join(REPO_DIR, fixtureOnlyRel);
      const beforeConfig = readFileSync(realConfig, "utf8");
      const beforeExtensionsMode = statSync(realExtensions).mode & 0o777;
      const beforeLauncher = readFileSync(realLauncher, "utf8");
      const beforeLauncherMode = statSync(realLauncher).mode & 0o777;
      const beforeQualifier = readFileSync(realQualifier, "utf8");
      const beforePackage = readFileSync(realPackage, "utf8");
      const beforePackageMode = statSync(realPackage).mode & 0o777;
      expect(existsSync(realFixtureOnly)).toBe(false);

      expect(() => checkoutCopy({ "../escape.txt": "x" })).toThrow(/must not contain "\.\."/);
      expect(() => checkoutCopy({ "a/../escape.txt": "x" })).toThrow(/must not contain "\.\."/);
      expect(() => checkoutCopy({ "/tmp/abs.txt": "x" })).toThrow(/must be relative/);
      expect(() => checkoutCopy({ "node_modules/pkg/index.js": "x" })).toThrow(/node_modules/);
      expect(() => checkoutCopy({ "package.json": "a", "./package.json": "b" })).toThrow(
        /duplicate replacement key/,
      );

      const copy = checkoutCopy({
        [`./${fixtureOnlyRel}`]: "changed",
        "cli/scripts/omp-qualify.ts": "export {};\n",
      });
      const copyConfig = join(copy, "SoT", ".omp", "config.yml");
      const copyExtensions = join(copy, "SoT", ".omp", "plugin", "extensions");
      const copyLauncher = join(copy, "docks-kit");
      const copyQualifier = join(copy, "cli", "scripts", "omp-qualify.ts");
      const copyPackage = join(copy, "package.json");
      const copyFixtureOnly = join(copy, fixtureOnlyRel);

      expect(lstatSync(copyConfig).isSymbolicLink()).toBe(false);
      expect(lstatSync(copyExtensions).isSymbolicLink()).toBe(false);
      expect(lstatSync(copyLauncher).isSymbolicLink()).toBe(false);
      expect(lstatSync(copyQualifier).isSymbolicLink()).toBe(false);
      expect(lstatSync(copyPackage).isSymbolicLink()).toBe(false);
      expect(lstatSync(copyFixtureOnly).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(copy, "cli", "test")).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(copy, "node_modules")).isSymbolicLink()).toBe(true);
      expect(readFileSync(copyFixtureOnly, "utf8")).toBe("changed");

      const copyExtensionsMode = statSync(copyExtensions).mode & 0o777;
      const copyPackageMode = statSync(copyPackage).mode & 0o777;
      chmodSync(copyExtensions, 0o555);
      chmodSync(copyPackage, 0o600);
      try {
        writeFileSync(copyConfig, `${beforeConfig}\nzzOverlayMutation: 1\n`);
        writeFileSync(copyPackage, '{"name":"mutated-copy"}\n');
        wrapLauncher(copy, ["echo overlay-test"]);
        chmodSync(copyLauncher, 0o700);

        expect(readFileSync(realConfig, "utf8")).toBe(beforeConfig);
        expect(statSync(realExtensions).mode & 0o777).toBe(beforeExtensionsMode);
        expect(readFileSync(realLauncher, "utf8")).toBe(beforeLauncher);
        expect(statSync(realLauncher).mode & 0o777).toBe(beforeLauncherMode);
        expect(readFileSync(realQualifier, "utf8")).toBe(beforeQualifier);
        expect(readFileSync(realPackage, "utf8")).toBe(beforePackage);
        expect(statSync(realPackage).mode & 0o777).toBe(beforePackageMode);
        expect(existsSync(realFixtureOnly)).toBe(false);
        expect(existsSync(`${realLauncher}.real`)).toBe(false);
      } finally {
        chmodSync(copyExtensions, copyExtensionsMode);
        chmodSync(copyPackage, copyPackageMode);
      }

      const normalizedExistingCopy = checkoutCopy({ "./package.json": '{"name":"normalized"}\n' });
      expect(readFileSync(join(normalizedExistingCopy, "package.json"), "utf8")).toBe(
        '{"name":"normalized"}\n',
      );
      expect(readFileSync(realPackage, "utf8")).toBe(beforePackage);
    });

    it("copies live additions, deletions, mode changes, type changes, and POSIX literal backslash filenames", () => {
      const repo = mkdtempSync(join(root, "live-checkout-source-"));
      const runGit = (...args: ReadonlyArray<string>): void => {
        const res = spawnSync("git", [...args], { cwd: repo, env: gitEnv(), encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      };
      runGit("init", "-q");
      writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
      writeFileSync(join(repo, "tracked.txt"), "v1\n");
      chmodSync(join(repo, "tracked.txt"), 0o644);
      writeFileSync(join(repo, "ephemeral.txt"), "remove-me\n");
      writeFileSync(join(repo, "morph.txt"), "was-file\n");
      writeFileSync(join(repo, "ignored.txt"), "secret-ignored\n");
      mkdirSync(join(repo, "nested"), { recursive: true });
      const literalBackslashRel = "nested/a\\b.txt";
      writeFileSync(join(repo, literalBackslashRel), "backslash-v1\n");
      runGit("add", ".gitignore", "tracked.txt", "morph.txt", literalBackslashRel);
      runGit("commit", "-q", "-m", "initial");

      const firstCopy = copyCheckoutTree(repo, join(root, "live-copy-1"));
      expect(readFileSync(join(firstCopy, "tracked.txt"), "utf8")).toBe("v1\n");
      expect(statSync(join(firstCopy, "tracked.txt")).mode & 0o777).toBe(0o644);
      expect(readFileSync(join(firstCopy, "ephemeral.txt"), "utf8")).toBe("remove-me\n");
      expect(existsSync(join(firstCopy, "ignored.txt"))).toBe(false);
      expect(readFileSync(join(firstCopy, literalBackslashRel), "utf8")).toBe("backslash-v1\n");
      expect(existsSync(join(firstCopy, "nested", "a"))).toBe(false);

      rmSync(join(repo, "ephemeral.txt"));
      writeFileSync(join(repo, "added-live.txt"), "new-file\n");
      chmodSync(join(repo, "added-live.txt"), 0o755);
      writeFileSync(join(repo, "tracked.txt"), "v2\n");
      chmodSync(join(repo, "tracked.txt"), 0o755);
      rmSync(join(repo, "morph.txt"));
      symlinkSync("tracked.txt", join(repo, "morph.txt"));

      const secondCopy = copyCheckoutTree(repo, join(root, "live-copy-2"), {
        [`./${literalBackslashRel}`]: "backslash-replaced\n",
      });
      expect(existsSync(join(secondCopy, "ephemeral.txt"))).toBe(false);
      expect(readFileSync(join(secondCopy, "added-live.txt"), "utf8")).toBe("new-file\n");
      expect(statSync(join(secondCopy, "added-live.txt")).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(secondCopy, "tracked.txt"), "utf8")).toBe("v2\n");
      expect(statSync(join(secondCopy, "tracked.txt")).mode & 0o777).toBe(0o755);
      expect(lstatSync(join(secondCopy, "morph.txt")).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(secondCopy, "morph.txt")).isFile()).toBe(true);
      expect(readFileSync(join(secondCopy, "morph.txt"), "utf8")).toBe("v2\n");
      writeFileSync(join(secondCopy, "morph.txt"), "mutated-morph\n");
      expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("v2\n");
      expect(readFileSync(join(secondCopy, "tracked.txt"), "utf8")).toBe("v2\n");
      expect(readFileSync(join(secondCopy, literalBackslashRel), "utf8")).toBe(
        "backslash-replaced\n",
      );
      expect(existsSync(join(secondCopy, "nested", "a"))).toBe(false);
      expect(readFileSync(join(repo, literalBackslashRel), "utf8")).toBe("backslash-v1\n");
    });

    it("enforces symlink containment and refuses replacements through symlinked paths", () => {
      const sandbox = mkdtempSync(join(root, "symlink-contain-"));
      const outsideFile = join(sandbox, "outside.txt");
      const outsideDir = join(sandbox, "outside-dir");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outsideFile, "outside-secret\n");
      writeFileSync(join(outsideDir, "nested.txt"), "outside-dir-secret\n");

      const repo = join(sandbox, "repo");
      mkdirSync(join(repo, "nested"), { recursive: true });
      const runGit = (...args: ReadonlyArray<string>): void => {
        const res = spawnSync("git", [...args], { cwd: repo, env: gitEnv(), encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      };
      runGit("init", "-q");
      writeFileSync(join(repo, "inside.txt"), "inside-v1\n");
      chmodSync(join(repo, "inside.txt"), 0o644);
      writeFileSync(join(repo, "nested", "keep.txt"), "nested-v1\n");
      symlinkSync("inside.txt", join(repo, "in-tree-file-link.txt"));
      symlinkSync(outsideFile, join(repo, "abs-escape.txt"));
      symlinkSync("../outside.txt", join(repo, "rel-escape.txt"));
      symlinkSync("../missing-outside.txt", join(repo, "dangling.txt"));
      symlinkSync("nested", join(repo, "in-tree-dir-link"));
      symlinkSync(outsideDir, join(repo, "escape-dir-link"));
      runGit("add", "-A");
      runGit("commit", "-q", "-m", "symlinks");

      const copy = copyCheckoutTree(repo, join(sandbox, "copy"));
      expect(lstatSync(join(copy, "in-tree-file-link.txt")).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(copy, "in-tree-file-link.txt")).isFile()).toBe(true);
      expect(readFileSync(join(copy, "in-tree-file-link.txt"), "utf8")).toBe("inside-v1\n");
      writeFileSync(join(copy, "in-tree-file-link.txt"), "copy-only-mutation\n");
      expect(readFileSync(join(repo, "inside.txt"), "utf8")).toBe("inside-v1\n");
      expect(readFileSync(join(copy, "inside.txt"), "utf8")).toBe("inside-v1\n");

      expect(lstatSync(join(copy, "abs-escape.txt"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(copy, "rel-escape.txt"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(copy, "dangling.txt"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(copy, "in-tree-dir-link"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(copy, "escape-dir-link"), { throwIfNoEntry: false })).toBeUndefined();

      expect(() =>
        copyCheckoutTree(repo, join(sandbox, "copy-src-dir-link"), {
          "in-tree-dir-link/pwn.txt": "bad\n",
        }),
      ).toThrow(/refuses symlink in source/);
      expect(existsSync(join(repo, "nested", "pwn.txt"))).toBe(false);

      expect(() =>
        copyCheckoutTree(repo, join(sandbox, "copy-escape-dir-link"), {
          "escape-dir-link/pwn.txt": "bad\n",
        }),
      ).toThrow(/refuses symlink in source/);
      expect(existsSync(join(outsideDir, "pwn.txt"))).toBe(false);

      const prebuiltDestDir = join(sandbox, "dest-with-dir-symlink");
      mkdirSync(prebuiltDestDir, { recursive: true });
      symlinkSync(outsideDir, join(prebuiltDestDir, "sym-dir"));
      expect(() => copyCheckoutTree(repo, prebuiltDestDir, { "sym-dir/pwn.txt": "bad\n" })).toThrow(
        /refuses symlink in destination/,
      );
      expect(existsSync(join(outsideDir, "pwn.txt"))).toBe(false);

      const prebuiltDestTarget = join(sandbox, "dest-with-file-symlink");
      mkdirSync(prebuiltDestTarget, { recursive: true });
      symlinkSync(outsideFile, join(prebuiltDestTarget, "inside.txt"));
      expect(() =>
        copyCheckoutTree(repo, prebuiltDestTarget, { "inside.txt": "overwrite\n" }),
      ).toThrow(/refuses symlink in destination/);

      expect(() =>
        copyCheckoutTree(repo, join(sandbox, "copy-null-escape-dir"), {
          "escape-dir-link/pwn.txt": null,
        }),
      ).toThrow(/refuses symlink in source/);
      expect(() =>
        copyCheckoutTree(repo, join(sandbox, "copy-null-intree-dir"), {
          "in-tree-dir-link/pwn.txt": null,
        }),
      ).toThrow(/refuses symlink in source/);
      expect(() =>
        copyCheckoutTree(repo, join(sandbox, "copy-null-escape-file"), {
          "abs-escape.txt": null,
        }),
      ).toThrow(/refuses symlink in source/);
      expect(() => copyCheckoutTree(repo, prebuiltDestDir, { "sym-dir/pwn.txt": null })).toThrow(
        /refuses symlink in destination/,
      );
      expect(() => copyCheckoutTree(repo, prebuiltDestTarget, { "inside.txt": null })).toThrow(
        /refuses symlink in destination/,
      );

      const omittedCopy = copyCheckoutTree(repo, join(sandbox, "copy-null-valid"), {
        "nested/keep.txt": null,
      });
      expect(existsSync(join(omittedCopy, "nested", "keep.txt"))).toBe(false);
      expect(readFileSync(join(omittedCopy, "inside.txt"), "utf8")).toBe("inside-v1\n");

      expect(readFileSync(outsideFile, "utf8")).toBe("outside-secret\n");
      expect(readFileSync(join(outsideDir, "nested.txt"), "utf8")).toBe("outside-dir-secret\n");
    });

    it("refuses tracked files whose source or destination parent directory is replaced by a symlink", () => {
      const sandbox = mkdtempSync(join(root, "parent-symlink-contain-"));
      const outsideDir = join(sandbox, "outside-docs");
      mkdirSync(outsideDir, { recursive: true });
      const outsideNote = join(outsideDir, "note.txt");
      writeFileSync(outsideNote, "external-secret-note\n");

      const repo = join(sandbox, "repo");
      mkdirSync(join(repo, "docs"), { recursive: true });
      const runGit = (...args: ReadonlyArray<string>): void => {
        const res = spawnSync("git", [...args], { cwd: repo, env: gitEnv(), encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      };
      runGit("init", "-q");
      writeFileSync(join(repo, "docs", "note.txt"), "tracked-inside-note\n");
      runGit("add", "docs/note.txt");
      runGit("commit", "-q", "-m", "tracked docs");

      const prebuiltDestParentLink = join(sandbox, "dest-parent-symlink");
      mkdirSync(prebuiltDestParentLink, { recursive: true });
      symlinkSync(outsideDir, join(prebuiltDestParentLink, "docs"));
      expect(() => copyCheckoutTree(repo, prebuiltDestParentLink)).toThrow(
        /refuses symlink in destination/,
      );
      expect(readFileSync(outsideNote, "utf8")).toBe("external-secret-note\n");

      const prebuiltDestLeafLink = join(sandbox, "dest-leaf-symlink");
      mkdirSync(join(prebuiltDestLeafLink, "docs"), { recursive: true });
      symlinkSync(outsideNote, join(prebuiltDestLeafLink, "docs", "note.txt"));
      expect(() => copyCheckoutTree(repo, prebuiltDestLeafLink)).toThrow(
        /refuses symlink in destination/,
      );
      expect(readFileSync(outsideNote, "utf8")).toBe("external-secret-note\n");

      rmSync(join(repo, "docs"), { recursive: true, force: true });
      symlinkSync(outsideDir, join(repo, "docs"));

      const refusedCopy = join(sandbox, "copy-after-parent-swap");
      expect(() => copyCheckoutTree(repo, refusedCopy)).toThrow(/refuses symlink in source/);
      expect(existsSync(join(refusedCopy, "docs", "note.txt"))).toBe(false);

      expect(() =>
        copyCheckoutTree(repo, join(sandbox, "copy-after-parent-swap-null"), {
          "docs/note.txt": null,
        }),
      ).toThrow(/refuses symlink in source/);

      expect(readFileSync(outsideNote, "utf8")).toBe("external-secret-note\n");
    });

    it("rejects a symlinked destinationRoot with or without a trailing slash", () => {
      const sandbox = mkdtempSync(join(root, "dest-root-symlink-"));
      const outsideDir = join(sandbox, "outside-target");
      mkdirSync(outsideDir, { recursive: true });
      const outsideKeep = join(outsideDir, "keep.txt");
      writeFileSync(outsideKeep, "external-sentinel\n");

      const repo = join(sandbox, "repo");
      mkdirSync(repo, { recursive: true });
      const runGit = (...args: ReadonlyArray<string>): void => {
        const res = spawnSync("git", [...args], { cwd: repo, env: gitEnv(), encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      };
      runGit("init", "-q");
      writeFileSync(join(repo, "tracked.txt"), "repo-tracked\n");
      runGit("add", "tracked.txt");
      runGit("commit", "-q", "-m", "tracked file");

      const destLink = join(sandbox, "link");
      symlinkSync(outsideDir, destLink);

      expect(() => copyCheckoutTree(repo, destLink)).toThrow(/refuses symlink in destination/);
      expect(() => copyCheckoutTree(repo, destLink, { "replaced.txt": "pwn\n" })).toThrow(
        /refuses symlink in destination/,
      );
      expect(() => copyCheckoutTree(repo, `${destLink}/`)).toThrow(
        /refuses symlink in destination/,
      );
      expect(() => copyCheckoutTree(repo, `${destLink}/`, { "replaced.txt": "pwn\n" })).toThrow(
        /refuses symlink in destination/,
      );
      expect(() => copyCheckoutTree(repo, `${destLink}///`)).toThrow(
        /refuses symlink in destination/,
      );
      expect(() => copyCheckoutTree(repo, `${destLink}/.`)).toThrow(
        /refuses symlink in destination/,
      );

      expect(lstatSync(destLink).isSymbolicLink()).toBe(true);
      expect(readdirSync(outsideDir)).toEqual(["keep.txt"]);
      expect(readFileSync(outsideKeep, "utf8")).toBe("external-sentinel\n");
    });

    it("rejects an empty destinationRoot and leaves the working directory untouched", () => {
      const sandbox = mkdtempSync(join(root, "dest-root-empty-"));
      const workDir = join(sandbox, "cwd");
      mkdirSync(workDir, { recursive: true });
      const sentinel = join(workDir, "keep.txt");
      writeFileSync(sentinel, "cwd-sentinel\n");

      const repo = join(sandbox, "repo");
      mkdirSync(repo, { recursive: true });
      const runGit = (...args: ReadonlyArray<string>): void => {
        const res = spawnSync("git", [...args], { cwd: repo, env: gitEnv(), encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      };
      runGit("init", "-q");
      writeFileSync(join(repo, "tracked.txt"), "repo-tracked\n");
      runGit("add", "tracked.txt");
      runGit("commit", "-q", "-m", "tracked file");

      const savedCwd = process.cwd();
      process.chdir(workDir);
      try {
        expect(() => copyCheckoutTree(repo, "")).toThrow(/requires a non-empty destination/);
        expect(() => copyCheckoutTree(repo, "", { "replaced.txt": "pwn\n" })).toThrow(
          /requires a non-empty destination/,
        );
      } finally {
        process.chdir(savedCwd);
      }

      expect(readdirSync(workDir)).toEqual(["keep.txt"]);
      expect(readFileSync(sentinel, "utf8")).toBe("cwd-sentinel\n");
    });

    it("ignores ambient GIT_DIR, GIT_WORK_TREE, and GIT_INDEX_FILE when setting up and copying a repo", () => {
      const sandbox = mkdtempSync(join(root, "ambient-git-"));
      const ambientRepo = join(sandbox, "ambient");
      const targetRepo = join(sandbox, "target");
      mkdirSync(ambientRepo, { recursive: true });
      mkdirSync(targetRepo, { recursive: true });

      const runGitIn = (dir: string, ...args: ReadonlyArray<string>): string => {
        const res = spawnSync("git", [...args], { cwd: dir, env: gitEnv(), encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
        return res.stdout;
      };

      runGitIn(ambientRepo, "init", "-q");
      writeFileSync(join(ambientRepo, "ambient-only.txt"), "do-not-touch\n");
      runGitIn(ambientRepo, "add", "ambient-only.txt");
      runGitIn(ambientRepo, "commit", "-q", "-m", "ambient initial");
      const ambientHeadBefore = runGitIn(ambientRepo, "rev-parse", "HEAD");
      const ambientStatusBefore = runGitIn(ambientRepo, "status", "--porcelain");
      const ambientIndexBefore = readFileSync(join(ambientRepo, ".git", "index"));

      const saved = {
        GIT_DIR: process.env["GIT_DIR"],
        GIT_WORK_TREE: process.env["GIT_WORK_TREE"],
        GIT_INDEX_FILE: process.env["GIT_INDEX_FILE"],
      };
      process.env["GIT_DIR"] = join(ambientRepo, ".git");
      process.env["GIT_WORK_TREE"] = ambientRepo;
      process.env["GIT_INDEX_FILE"] = join(ambientRepo, ".git", "index");
      try {
        runGitIn(targetRepo, "init", "-q");
        writeFileSync(join(targetRepo, "target-only.txt"), "isolated-copy\n");
        runGitIn(targetRepo, "add", "target-only.txt");
        runGitIn(targetRepo, "commit", "-q", "-m", "target initial");

        const copy = copyCheckoutTree(targetRepo, join(sandbox, "target-copy"));
        expect(readFileSync(join(copy, "target-only.txt"), "utf8")).toBe("isolated-copy\n");
        expect(existsSync(join(copy, "ambient-only.txt"))).toBe(false);
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }

      expect(runGitIn(ambientRepo, "rev-parse", "HEAD")).toBe(ambientHeadBefore);
      expect(runGitIn(ambientRepo, "status", "--porcelain")).toBe(ambientStatusBefore);
      expect(readFileSync(join(ambientRepo, ".git", "index")).equals(ambientIndexBefore)).toBe(
        true,
      );
    });
  },
);
