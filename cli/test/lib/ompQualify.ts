import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, onTestFinished } from "vitest";

import { isObject, type Json, parseJson } from "../../src/engine-native/jq";
import type { JsonObject } from "../../src/engine-native/sharedTypes";
import { shellQuote } from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { socketFileName } from "../../talk/transport/endpoint";
import { BUN_RUNTIME } from "./cliEntry";
import { REPO_DIR } from "./goldenResources";
import { registerSuiteCleanup } from "./suiteCleanup";

export const WINDOWS = process.platform === "win32";
export const SCRIPT = join(REPO_DIR, "cli", "scripts", "omp-qualify.ts");
export const PLATFORM_LINE = "omp-qualify.ts runs on Linux and macOS only";

interface RepoTreeNode {
  readonly dirs: Map<string, RepoTreeNode>;
  readonly files: Set<string>;
}

const OVERLAY_COPY_TREES = new Set(["SoT", "cli/src", ".agents/skills/verify/scripts"]);
const OVERLAY_COPY_FILES = new Set(["docks-kit", "cli/scripts/omp-qualify.ts"]);

let cachedRepoFiles: ReadonlyArray<string> | undefined;
let cachedRepoTree: RepoTreeNode | undefined;

function repoFiles(): ReadonlyArray<string> {
  if (cachedRepoFiles !== undefined) return cachedRepoFiles;
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: REPO_DIR, encoding: "utf8" },
  );
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  cachedRepoFiles = [...new Set(listed.stdout.split("\0").filter(Boolean))];
  return cachedRepoFiles;
}

function repoTree(): RepoTreeNode {
  if (cachedRepoTree !== undefined) return cachedRepoTree;
  const rootNode: RepoTreeNode = { dirs: new Map(), files: new Set() };
  for (const file of repoFiles()) {
    const parts = file.split("/");
    let node = rootNode;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const part = parts[index];
      if (part === undefined) continue;
      let child = node.dirs.get(part);
      if (child === undefined) {
        child = { dirs: new Map(), files: new Set() };
        node.dirs.set(part, child);
      }
      node = child;
    }
    const leaf = parts[parts.length - 1];
    if (leaf !== undefined) node.files.add(leaf);
  }
  cachedRepoTree = rootNode;
  return rootNode;
}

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

function registryPause(dir: string): string {
  const paused = JSON.stringify(join(dir, "paused"));
  const release = JSON.stringify(join(dir, "release"));
  return [
    `  writeFileSync(${paused}, "", { flag: "wx" });`,
    `  for (let step = 0; step < ${String(LIFETIME_STEPS)} && lstatSync(${release}, { throwIfNoEntry: false }) === undefined; step += 1) {`,
    "    const pause = Promise.withResolvers<void>();",
    "    setTimeout(pause.resolve, 100);",
    "    await pause.promise;",
    "  }",
    "",
  ].join("\n");
}

export function replaceOnce(
  source: string,
  pattern: string | RegExp,
  replacement: (match: string) => string,
): string {
  let matches = 0;
  const copy = source.replaceAll(pattern, (match) => {
    matches += 1;
    return replacement(match);
  });
  if (matches !== 1)
    throw new Error(`expected one fixture match for ${String(pattern)}, found ${matches}`);
  return copy;
}

function fixtureDeadlines(
  source: string,
  times: Readonly<Record<string, string | undefined>>,
): string {
  let copy = source;
  for (const [name, value] of Object.entries(times)) {
    if (value === undefined) continue;
    copy = replaceOnce(
      copy,
      new RegExp(`^const ${name} = [\\d_]+;$`, "gm"),
      () => `const ${name} = ${value};`,
    );
  }
  return copy;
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

export function stubDriver(records: string, extra: readonly string[] = []): string[] {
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
    '  spawnSync(`${values.repo}/docks-kit`, ["scratch", "remove", folder]);',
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

  function checkoutCopy(replace: Readonly<Record<string, string | null>>): string {
    stubCount += 1;
    const copy = join(root, `${String(stubCount)}-checkout`);
    mkdirSync(copy, { recursive: true });
    if (WINDOWS) {
      for (const file of repoFiles()) {
        const source = join(REPO_DIR, file);
        const target = join(copy, file);
        if (replace[file] === null || !existsSync(source) || !statSync(source).isFile()) continue;
        mkdirSync(dirname(target), { recursive: true });
        const text = replace[file];
        if (text === undefined) copyFileSync(source, target);
        else writeFileSync(target, text);
        chmodSync(target, statSync(source).mode & 0o777);
      }
      symlinkSync(join(REPO_DIR, "node_modules"), join(copy, "node_modules"), "junction");
      return copy;
    }

    const dirtyDirs = new Set<string>([""]);
    const markAncestors = (relPath: string): void => {
      const parts = relPath.split("/");
      let current = "";
      for (let index = 0; index < parts.length - 1; index += 1) {
        const part = parts[index];
        if (part === undefined) continue;
        current = current === "" ? part : `${current}/${part}`;
        dirtyDirs.add(current);
      }
    };
    for (const dir of OVERLAY_COPY_TREES) {
      markAncestors(dir);
      dirtyDirs.add(dir);
    }
    for (const file of OVERLAY_COPY_FILES) markAncestors(file);
    for (const file of Object.keys(replace)) markAncestors(file);

    const written = new Set<string>();
    const walk = (node: RepoTreeNode, relDir: string, mustCopy: boolean): void => {
      for (const [name, child] of node.dirs) {
        const childRel = relDir === "" ? name : `${relDir}/${name}`;
        const childMustCopy = mustCopy || OVERLAY_COPY_TREES.has(childRel);
        if (childMustCopy || dirtyDirs.has(childRel)) {
          mkdirSync(join(copy, childRel), { recursive: true });
          walk(child, childRel, childMustCopy);
        } else {
          symlinkSync(join(REPO_DIR, childRel), join(copy, childRel));
        }
      }
      for (const name of node.files) {
        const relFile = relDir === "" ? name : `${relDir}/${name}`;
        const source = join(REPO_DIR, relFile);
        const target = join(copy, relFile);
        if (replace[relFile] === null || !existsSync(source) || !statSync(source).isFile()) {
          written.add(relFile);
          continue;
        }
        const text = replace[relFile];
        if (text !== undefined) {
          writeFileSync(target, text);
          chmodSync(target, statSync(source).mode & 0o777);
          written.add(relFile);
        } else if (mustCopy || OVERLAY_COPY_FILES.has(relFile)) {
          copyFileSync(source, target);
          chmodSync(target, statSync(source).mode & 0o777);
        } else {
          symlinkSync(source, target);
        }
      }
    };
    walk(repoTree(), "", false);
    for (const [relFile, text] of Object.entries(replace)) {
      if (text === null || written.has(relFile)) continue;
      const target = join(copy, relFile);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    symlinkSync(join(REPO_DIR, "node_modules"), join(copy, "node_modules"));
    return copy;
  }

  function removeAfterTest(paths: () => readonly string[]): void {
    onTestFinished(() => {
      for (const path of paths())
        if (existsSync(path))
          spawnSync(join(REPO_DIR, "docks-kit"), ["scratch", "remove", path], {
            env: { ...process.env, HOME: home, TMPDIR: temporary },
          });
    }, CASE_TIMEOUT_MS);
  }

  function smokeCopy(
    times: {
      deadline?: string;
      grace?: string;
      modes?: readonly string[];
      registryPause?: string;
      stallBarrier?: boolean;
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
    let qualifier = fixtureDeadlines(readFileSync(SCRIPT, "utf8"), {
      SMOKE_TIMEOUT_MS: times.deadline,
      SMOKE_GRACE_MS: times.grace,
      SWEEP_CUTOFF_MS: "2_000",
    });
    if (times.modes !== undefined) {
      qualifier = replaceOnce(
        qualifier,
        /^const SMOKE_MODES = \[[^\]]*\] as const;$/gm,
        () => `const SMOKE_MODES = ${JSON.stringify(times.modes)} as const;`,
      );
    }
    if (times.registryPause !== undefined) {
      const pause = registryPause(times.registryPause);
      qualifier = replaceOnce(
        qualifier,
        /async function provisionRegistry\(\): Promise<\{ folder\?: string; failure\?: string \}> \{\n/g,
        (header) => `${header}${pause}`,
      );
    }
    const smokeFile = ".agents/skills/verify/scripts/omp-smoke.ts";
    let smoke =
      driver === undefined
        ? fixtureDeadlines(readFileSync(join(REPO_DIR, smokeFile), "utf8"), {
            REGISTRY_TIMEOUT_MS: "3_000",
            GROUP_PHASE_MS: "3_000",
            DAEMON_PHASE_MS: "6_000",
            SWEEP_CUTOFF_MS: "8_000",
            CLEANUP_BUDGET_MS: "13_000",
          })
        : [...driver, ""].join("\n");
    if (driver === undefined)
      smoke = replaceOnce(
        smoke,
        "for (;;) {\n    if (Date.now() >= stopAt) return undefined;",
        () => `for (let completedPolls = 0; ; completedPolls++) {
    if (Date.now() >= stopAt) {
      if (completedPolls === 0) throw new Error("no completed registry poll");
      return undefined;
    }`,
      );
    if (times.stallBarrier)
      smoke = replaceOnce(
        smoke,
        "const pendingScans = new Set<Promise<unknown>>();",
        () => "const pendingScans = new Set<Promise<unknown>>([new Promise(() => {})]);",
      );
    const replaced: Record<string, string> = {
      "cli/scripts/omp-qualify.ts": qualifier,
      [smokeFile]: smoke,
    };
    if (times.rootsProbe !== undefined) {
      const file = "cli/src/engine-native/scratch.ts";
      const source = readFileSync(join(REPO_DIR, file), "utf8");
      const pattern =
        /export const allowedRemovalRoots = Effect\.fnUntraced\(function\* \(input: \{[^}]*\}\) \{\n/g;
      const probe = `  require("node:fs").appendFileSync(${JSON.stringify(times.rootsProbe)}, \`\${process.argv[1]}\\n\`);\n`;
      replaced[file] = replaceOnce(source, pattern, (header) => `${header}${probe}`);
    }
    if (times.stallLookup !== undefined) {
      const { program, marker, fragment, settled = 0 } = times.stallLookup;
      const file = ".agents/skills/verify/scripts/smokeFolders.ts";
      const source = readFileSync(join(REPO_DIR, file), "utf8");
      const pattern = /export function pathState\([\s\S]*?\): Promise<PathState> \{\n/g;
      const lookups = JSON.stringify(`${marker}.lookups`);
      const stall = [
        `  if (process.argv[1]?.endsWith(${JSON.stringify(program)}) && require("node:fs").existsSync(${JSON.stringify(marker)}) && path.includes(${JSON.stringify(fragment)})) {`,
        `    require("node:fs").appendFileSync(${lookups}, \`\${path}\\n\`);`,
        `    if (require("node:fs").readFileSync(${lookups}, "utf8").split("\\n").filter(Boolean).length > ${String(settled)})`,
        "      lstat = () => Promise.withResolvers<never>().promise;",
        "  }",
        "",
      ].join("\n");
      replaced[file] = replaceOnce(source, pattern, (header) => `${header}${stall}`);
    }
    return checkoutCopy(replaced);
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
    stubOmp,
    qualify,
    releaseAfterTest,
    checkoutCopy,
    removeAfterTest,
    smokeCopy,
    hangingOmp,
    recordingOmp,
    hangingRecords,
  };
}
