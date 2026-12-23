import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, onTestFinished } from "vitest";

import { isObject, parseJson } from "../../src/runtime/jq";
import type { Json, JsonObject } from "../../src/runtime/sharedTypes";
import type { QualifyHooks } from "../../scripts/omp-qualify";
import type { SmokeHooks } from "../../../.agents/skills/verify/scripts/omp-smoke";
import { shellQuote } from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { socketFileName } from "../../talk/transport/endpoint";
import { BUN_RUNTIME } from "./cliEntry";
import { REPO_DIR } from "./goldenResources";
import { registerSuiteCleanup } from "./suiteCleanup";

export const WINDOWS = process.platform === "win32";
export const SCRIPT = join(REPO_DIR, "cli", "scripts", "omp-qualify.ts");
const SMOKE_SCRIPT = join(REPO_DIR, ".agents", "skills", "verify", "scripts", "omp-smoke.ts");
const SCAN_SCRIPT = join(
  REPO_DIR,
  ".agents",
  "skills",
  "verify",
  "scripts",
  "smokeRegistryScan.ts",
);
export const REAL_LAUNCHER = join(REPO_DIR, "docks-kit");
export const PLATFORM_LINE = "omp-qualify.ts runs on Linux and macOS only";

export const CASE_TIMEOUT_MS = 120_000;

export interface Run {
  readonly code: number | null;
  readonly lines: readonly string[];
  readonly stderr: string;
  readonly report: JsonObject;
}

interface QualifyOptions {
  readonly script?: string;
  readonly pathFirst?: string;
  readonly reportPath?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface StallLookupHook {
  readonly marker: string;
  readonly fragment: string;
  readonly settled?: number;
}

export interface QualifyShimOptions {
  readonly repo?: string;
  readonly launcher?: string;
  readonly smokeScript?: string;
  readonly smokeModes?: QualifyHooks["smokeModes"];
  readonly smokeTimeoutMs?: number;
  readonly smokeGraceMs?: number;
  readonly sweepCutoffMs?: number;
  readonly launcherTimeoutMs?: number;
  readonly activeWaitMs?: number;
  readonly registryPauseDir?: string;
  readonly rootsProbeFile?: string;
  readonly stallLookup?: StallLookupHook;
  readonly extraImports?: readonly string[];
  readonly runnersExpr?: string;
}

export interface SmokeShimOptions {
  readonly launcher?: string;
  readonly registryTimeoutMs?: SmokeHooks["registryTimeoutMs"];
  readonly groupPhaseMs?: number;
  readonly daemonPhaseMs?: number;
  readonly sweepCutoffMs?: number;
  readonly cleanupBudgetMs?: number;
  readonly stallBarrier?: boolean;
  readonly requireCompletedPoll?: boolean;
  readonly stallLookup?: StallLookupHook;
}

function callLog(stub: string): string {
  return join(dirname(stub), "calls.log");
}

export function ompCalls(stub: string): string[] {
  const log = callLog(stub);
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

export function fileLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

export const LIFETIME_STEPS = 600;

export function waitForRelease(release: string): string {
  return `n=0; while [ ! -e ${release} ] && [ "$n" -lt ${String(LIFETIME_STEPS)} ]; do sleep 0.1; n=$((n + 1)); done`;
}

export function processLive(pid: number): boolean {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout;
  return state.trim() !== "" && !state.trim().startsWith("Z");
}

export function check(run: Run, name: string): JsonObject {
  const checks = run.report["checks"];
  const entry: Json | undefined =
    checks !== undefined && isObject(checks) ? checks[name] : undefined;
  return entry !== undefined && isObject(entry) ? entry : {};
}

export function expectSummary(run: Run, line: string, code: number): void {
  expect(run.lines).toContainEqual(expect.stringMatching(new RegExp(`^${line}(?: |$)`)));
  expect(
    run.lines.filter((each) => each.startsWith("PASS ") && !each.startsWith("PASS version")),
  ).toEqual([]);
  expect(run.code).toBe(code);
}

function stallLookupExpr(stall: StallLookupHook): string {
  const lookups = JSON.stringify(`${stall.marker}.lookups`);
  const settled = stall.settled ?? 0;
  return [
    "async (targetPath: string) => {",
    `  if (existsSync(${JSON.stringify(stall.marker)}) && targetPath.includes(${JSON.stringify(stall.fragment)})) {`,
    `    appendFileSync(${lookups}, \`\${targetPath}\\n\`);`,
    `    if (readFileSync(${lookups}, "utf8").split("\\n").filter(Boolean).length > ${String(settled)})`,
    "      return Promise.withResolvers<never>().promise;",
    "  }",
    "  return lstatAsync(targetPath);",
    "}",
  ].join("\n");
}

function registryPauseExpr(dir: string): string {
  const paused = JSON.stringify(join(dir, "paused"));
  const release = JSON.stringify(join(dir, "release"));
  return [
    "async () => {",
    `  writeFileSync(${paused}, "", { flag: "wx" });`,
    `  for (let step = 0; step < ${String(LIFETIME_STEPS)} && lstatSync(${release}, { throwIfNoEntry: false }) === undefined; step += 1) {`,
    "    const pause = Promise.withResolvers<void>();",
    "    setTimeout(pause.resolve, 100);",
    "    await pause.promise;",
    "  }",
    "}",
  ].join("\n");
}

export function smokeModes(run: Run): JsonObject[] {
  const details = check(run, "smoke")["details"];
  const modes = details !== undefined && isObject(details) ? details["modes"] : undefined;
  return Array.isArray(modes) ? modes.filter((mode) => isObject(mode)) : [];
}

export function smokeStdout(mode: JsonObject | undefined): string {
  const stdout = mode?.["stdout"] ?? "";
  if (typeof stdout !== "string") throw new Error("Smoke mode stdout must be a string");
  return stdout;
}

export function expectDriverSignals(run: Run, sent: "SIGTERM" | "SIGTERM and SIGKILL"): void {
  const drivers = smokeModes(run).slice(0, 4);
  expect(drivers.map((mode) => mode["mode"])).toEqual(["load", "hooks", "agents", "plugin-only"]);
  for (const mode of drivers) {
    expect(mode).toMatchObject({ status: "invalid", sent });
    expect(mode["stopReason"]).toBeUndefined();
  }
}

export function expectEmptyAttribution(load: JsonObject | undefined): void {
  expect(load).toMatchObject({ mode: "load", sent: "no signal" });
  expect(load?.["failures"]).toContainEqual(
    expect.stringMatching(
      /^FAIL registry: session: no valid entry of process \d+ with the folder /,
    ),
  );
}

export function presentLines(run: Run): string[] {
  return smokeModes(run)
    .slice(0, 4)
    .flatMap((mode) => (Array.isArray(mode["present"]) ? mode["present"] : []))
    .filter((line) => typeof line === "string");
}

export function stubDriver(
  records: string,
  extra: readonly string[] = [],
  launcherPath?: string,
): string[] {
  const launcherExpr =
    launcherPath === undefined ? "`${values.repo}/docks-kit`" : JSON.stringify(launcherPath);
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

    "void chmodSync; void writeFileSync;",
    "let code = 0;",
    ...extra,
    "for (const folder of [scratch, registry]) {",
    `  spawnSync(${launcherExpr}, ["scratch", "remove", folder]);`,
    "  if (existsSync(folder)) {",
    "    console.log(`cleanup: unconfirmed ${folder}: the launcher did not remove it`);",
    "    code = 3;",
    "  } else console.log(`cleanup: removed ${folder}`);",
    "}",
    "process.exit(code);",
  ];
}

export function driverRecords(
  records: string,
): Array<{ mode: string; registry: string; scratch: string; tmpdir: string }> {
  return fileLines(records).map((line) => {
    const [mode = "", registry = "", scratch = "", temporaryRoot = ""] = line.split(" ");
    return { mode, registry, scratch, tmpdir: temporaryRoot };
  });
}

export function recordedFolders(records: string): Array<{ scratch: string; registry: string }> {
  const fields = existsSync(records) ? readFileSync(records, "utf8").split("\0") : [];
  const calls: Array<{ scratch: string; registry: string }> = [];
  for (let index = 0; index + 1 < fields.length; index += 2)
    calls.push({ scratch: dirname(fields[index]), registry: fields[index + 1] });
  return calls;
}

function splitRecord(line: string): [string, string] {
  const space = line.indexOf(" ");
  return space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
}

export function createQualifyFixture() {
  const fixtureRoots: string[] = [];
  let root: string;
  let home: string;
  let temporary: string;
  let longestFixtureSocket: string;

  function prepareFolders() {
    root = mkdtempSync(join(tmpdir(), "omp-qualify-test-"));
    fixtureRoots.push(root);
    home = join(root, "home");

    mkdirSync(home, { mode: 0o700 });

    temporary = WINDOWS ? join(root, "tmp") : mkdtempSync("/tmp/oq-");
    if (WINDOWS) mkdirSync(temporary, { mode: 0o700 });
    else fixtureRoots.push(temporary);

    longestFixtureSocket = join(realpathSync(temporary), "dkt-XXXXXX", socketFileName(4_194_304));

    return { root, home, temporary };
  }

  function expectShortTemporaryRoot(): void {
    expect(Buffer.byteLength(longestFixtureSocket)).toBeLessThanOrEqual(103);
  }

  function removeFixtureRoots(): void {
    for (const folder of fixtureRoots) rmSync(folder, { recursive: true, force: true });
  }

  const SUITE_CLEANUP_MS = 60_000;
  registerSuiteCleanup(removeFixtureRoots, SUITE_CLEANUP_MS);

  let stubCount = 0;

  function writeExecutable(name: string, body: string): string {
    stubCount += 1;
    const folder = join(root, `${String(stubCount)}-${name}`);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  function wrapLauncher(lines: readonly string[]): string {
    return writeExecutable(
      "docks-kit",
      [...lines, `exec ${shellQuote(REAL_LAUNCHER)} "$@"`].join("\n"),
    );
  }

  function miniRepo(
    options: {
      readonly config?: string | null;
      readonly models?: string | null;
      readonly copyPlugin?: boolean;
    } = {},
  ): string {
    stubCount += 1;
    const dir = join(root, `${String(stubCount)}-repo`);
    const ompDir = join(dir, "SoT", ".omp");
    mkdirSync(ompDir, { recursive: true });
    const sourceOmp = join(REPO_DIR, "SoT", ".omp");
    if (options.config !== null) {
      if (options.config === undefined)
        copyFileSync(join(sourceOmp, "config.yml"), join(ompDir, "config.yml"));
      else writeFileSync(join(ompDir, "config.yml"), options.config);
    }
    if (options.models !== null) {
      if (options.models === undefined)
        copyFileSync(join(sourceOmp, "models.yml"), join(ompDir, "models.yml"));
      else writeFileSync(join(ompDir, "models.yml"), options.models);
    }
    if (options.copyPlugin === true) {
      cpSync(join(sourceOmp, "plugin"), join(ompDir, "plugin"), { recursive: true });
    }
    return dir;
  }

  function writeStubDriver(lines: readonly string[]): string {
    stubCount += 1;
    const path = join(root, `${String(stubCount)}-driver.ts`);
    writeFileSync(path, `${lines.join("\n")}\n`);
    return path;
  }

  function writeSmokeShim(options: SmokeShimOptions = {}): string {
    let scanShimPath: string | undefined;
    if (options.requireCompletedPoll === true || options.registryTimeoutMs !== undefined) {
      stubCount += 1;
      scanShimPath = join(root, `${String(stubCount)}-scan-shim.ts`);
      const scanFields: string[] = [];
      if (options.registryTimeoutMs !== undefined)
        scanFields.push(`registryTimeoutMs: ${String(options.registryTimeoutMs)}`);
      if (options.requireCompletedPoll === true) scanFields.push("requireCompletedPoll: true");
      writeFileSync(
        scanShimPath,
        [
          `import { runScanChild } from ${JSON.stringify(SCAN_SCRIPT)};`,
          `process.exit(await runScanChild(process.argv[2] ?? "", { ${scanFields.join(", ")} }));`,
          "",
        ].join("\n"),
      );
    }
    stubCount += 1;
    const path = join(root, `${String(stubCount)}-smoke-shim.ts`);
    const imports = [`import { runSmoke } from ${JSON.stringify(SMOKE_SCRIPT)};`];
    if (options.stallLookup !== undefined) {
      imports.push(
        'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
        'import { lstat as lstatAsync } from "node:fs/promises";',
      );
    }
    const fields: string[] = [];
    if (options.launcher !== undefined)
      fields.push(`launcher: ${JSON.stringify(options.launcher)}`);
    if (scanShimPath !== undefined) fields.push(`scanChildScript: ${JSON.stringify(scanShimPath)}`);
    if (options.registryTimeoutMs !== undefined)
      fields.push(`registryTimeoutMs: ${String(options.registryTimeoutMs)}`);
    if (options.groupPhaseMs !== undefined)
      fields.push(`groupPhaseMs: ${String(options.groupPhaseMs)}`);
    if (options.daemonPhaseMs !== undefined)
      fields.push(`daemonPhaseMs: ${String(options.daemonPhaseMs)}`);
    if (options.sweepCutoffMs !== undefined)
      fields.push(`sweepCutoffMs: ${String(options.sweepCutoffMs)}`);
    if (options.cleanupBudgetMs !== undefined)
      fields.push(`cleanupBudgetMs: ${String(options.cleanupBudgetMs)}`);
    if (options.stallBarrier === true) fields.push("stallBarrier: true");
    if (options.stallLookup !== undefined)
      fields.push(`lstat: ${stallLookupExpr(options.stallLookup)}`);
    writeFileSync(
      path,
      [
        ...imports,
        `process.exit(await runSmoke(process.argv.slice(2), {`,
        ...fields.map((field) => `  ${field},`),
        "}));",
        "",
      ].join("\n"),
    );
    return path;
  }

  function writeQualifyShim(options: QualifyShimOptions = {}): string {
    stubCount += 1;
    const path = join(root, `${String(stubCount)}-qualify-shim.ts`);
    const imports = [
      `import { runQualify } from ${JSON.stringify(SCRIPT)};`,
      ...(options.extraImports ?? []),
    ];
    if (
      options.registryPauseDir !== undefined ||
      options.rootsProbeFile !== undefined ||
      options.stallLookup !== undefined
    ) {
      imports.push(
        'import { appendFileSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";',
      );
    }
    if (options.stallLookup !== undefined) {
      imports.push('import { lstat as lstatAsync } from "node:fs/promises";');
    }
    const fields: string[] = [];
    if (options.repo !== undefined) fields.push(`repo: ${JSON.stringify(options.repo)}`);
    if (options.launcher !== undefined)
      fields.push(`launcher: ${JSON.stringify(options.launcher)}`);
    if (options.smokeScript !== undefined)
      fields.push(`smokeScript: ${JSON.stringify(options.smokeScript)}`);
    if (options.smokeModes !== undefined)
      fields.push(`smokeModes: ${JSON.stringify(options.smokeModes)}`);
    if (options.smokeTimeoutMs !== undefined)
      fields.push(`smokeTimeoutMs: ${String(options.smokeTimeoutMs)}`);
    if (options.smokeGraceMs !== undefined)
      fields.push(`smokeGraceMs: ${String(options.smokeGraceMs)}`);
    if (options.sweepCutoffMs !== undefined)
      fields.push(`sweepCutoffMs: ${String(options.sweepCutoffMs)}`);
    if (options.launcherTimeoutMs !== undefined)
      fields.push(`launcherTimeoutMs: ${String(options.launcherTimeoutMs)}`);
    if (options.activeWaitMs !== undefined)
      fields.push(`activeWaitMs: ${String(options.activeWaitMs)}`);
    if (options.registryPauseDir !== undefined)
      fields.push(`beforeRegistry: ${registryPauseExpr(options.registryPauseDir)}`);
    if (options.rootsProbeFile !== undefined)
      fields.push(
        `onReadRemovalRoots: () => appendFileSync(${JSON.stringify(options.rootsProbeFile)}, "omp-qualify\\n")`,
      );
    if (options.stallLookup !== undefined)
      fields.push(`lstat: ${stallLookupExpr(options.stallLookup)}`);
    if (options.runnersExpr !== undefined) fields.push(`runners: ${options.runnersExpr}`);
    writeFileSync(
      path,
      [
        ...imports,
        `process.exit(await runQualify(process.argv.slice(2), {`,
        ...fields.map((field) => `  ${field},`),
        "}));",
        "",
      ].join("\n"),
    );
    return path;
  }

  function smokeShim(
    options: {
      readonly deadlineMs?: number;
      readonly graceMs?: number;
      readonly modes?: QualifyHooks["smokeModes"];
      readonly repo?: string;
      readonly launcher?: string;
      readonly registryPauseDir?: string;
      readonly rootsProbeFile?: string;
      readonly stallBarrier?: boolean;
      readonly stallQualifyLookup?: StallLookupHook;
      readonly stallSmokeLookup?: StallLookupHook;
    },
    driver?: readonly string[],
  ): string {
    expectShortTemporaryRoot();
    const smokeScriptPath =
      driver === undefined
        ? writeSmokeShim({
            launcher: options.launcher,
            registryTimeoutMs: 3_000,
            groupPhaseMs: 3_000,
            daemonPhaseMs: 6_000,
            sweepCutoffMs: 8_000,
            cleanupBudgetMs: 13_000,
            stallBarrier: options.stallBarrier,
            requireCompletedPoll: true,
            stallLookup: options.stallSmokeLookup,
          })
        : writeStubDriver(driver);
    return writeQualifyShim({
      repo: options.repo,
      launcher: options.launcher,
      smokeScript: smokeScriptPath,
      smokeModes: options.modes,
      smokeTimeoutMs: options.deadlineMs,
      smokeGraceMs: options.graceMs,
      sweepCutoffMs: 2_000,
      registryPauseDir: options.registryPauseDir,
      rootsProbeFile: options.rootsProbeFile,
      stallLookup: options.stallQualifyLookup,
    });
  }

  function stubOmp(commands: {
    version?: string;
    config?: string;
    ttsr?: string;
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
        "  *) exit 0 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(stub, 0o755);
    return stub;
  }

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

  function releaseAfterTest(...files: string[]): string {
    stubCount += 1;
    const release = join(root, `release-${String(stubCount)}`);
    onTestFinished(async () => {
      writeFileSync(release, "");
      const until = Date.now() + 3_000;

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

  function removeAfterTest(paths: () => readonly string[]): void {
    onTestFinished(() => {
      for (const path of paths())
        if (existsSync(path))
          spawnSync(REAL_LAUNCHER, ["scratch", "remove", path], {
            env: { ...process.env, HOME: home, TMPDIR: temporary },
          });
    }, CASE_TIMEOUT_MS);
  }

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
      folders: () => [
        ...new Set([
          ...fileLines(records.homes).map((path) => dirname(path)),
          ...fileLines(records.registries),
        ]),
      ],
    };
  }

  return {
    prepareFolders,
    writeExecutable,
    wrapLauncher,
    miniRepo,
    writeSmokeShim,
    writeQualifyShim,
    smokeShim,
    stubOmp,
    qualify,
    releaseAfterTest,
    removeAfterTest,
    hangingOmp,
    recordingOmp,
    hangingRecords,
  };
}
