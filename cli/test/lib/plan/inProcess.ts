import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Clock, Duration, Effect, Layer } from "effect";

import { fileOperation } from "../../../src/fileOperation";
import { runPlanWithServices } from "../../../src/plan/commands";
import { CHECKOUT_GIT_ENV, GIT_ENV } from "../../../src/plan/git";
import { PlanOutput } from "../../../src/plan/output";
import {
  HostUptime,
  MAX_OUTPUT_MIB,
  PlanFiles,
  PlanProcess,
  PlanRepository,
  PlanWaits,
  type ClockReading,
  type FilePath,
  type ProcessControl,
  type ProcessOptions,
  type ProcessResult,
  type PublicationWindow,
} from "../../../src/plan/services";
import { LateStartError, SpawnError } from "../../../src/plan/types";
import { errnoCode } from "../../../src/runtime/errorText";
import { invokeGhStub } from "../../fixtures/gh-stub/ghStub.ts";
import { isGitVariable } from "../gitFixture";
import { removeTree } from "../goldenResources";
import type { PlanCliContext } from "./harness";

const MAX_OUTPUT_BYTES = MAX_OUTPUT_MIB * 1024 * 1024;
const NANOS_PER_MILLI = 1_000_000;
const UPTIME_ALLOWANCE_MS = 2_000;

const GIT_BEHAVIOR_KEYS = new Set([
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OPTIONAL_LOCKS",
  "GIT_NO_LAZY_FETCH",
  "LC_ALL",
]);

const isAmbientGitVariable = (key: string): boolean =>
  isGitVariable(key) && !GIT_BEHAVIOR_KEYS.has(key);

interface GitEnvSnapshots {
  readonly host: Map<string, string | undefined>;
  readonly gitEnv: Map<string, string | undefined>;
  readonly checkoutGitEnv: Map<string, string | undefined>;
}

function snapshotAndStripGitEnv(
  target: NodeJS.ProcessEnv,
  predicate: (key: string) => boolean,
): Map<string, string | undefined> {
  const snapshot = new Map<string, string | undefined>();
  for (const key of Object.keys(target)) {
    if (predicate(key)) {
      snapshot.set(key, target[key]);
      delete target[key];
    }
  }
  return snapshot;
}

function restoreGitEnvSnapshot(
  target: NodeJS.ProcessEnv,
  predicate: (key: string) => boolean,
  snapshot: Map<string, string | undefined>,
): void {
  for (const key of Object.keys(target)) {
    if (predicate(key) && !snapshot.has(key)) {
      delete target[key];
    }
  }
  for (const [key, value] of snapshot) {
    if (value === undefined) delete target[key];
    else target[key] = value;
  }
}

let activeGitSanitizers = 0;
let savedHostGitEnv: GitEnvSnapshots | undefined;

function acquireCleanHostGitEnv(): () => void {
  if (activeGitSanitizers === 0) {
    savedHostGitEnv = {
      host: snapshotAndStripGitEnv(process.env, isGitVariable),
      gitEnv: snapshotAndStripGitEnv(GIT_ENV, isAmbientGitVariable),
      checkoutGitEnv: snapshotAndStripGitEnv(CHECKOUT_GIT_ENV, isAmbientGitVariable),
    };
  }
  activeGitSanitizers += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGitSanitizers -= 1;
    if (activeGitSanitizers === 0) {
      const snapshots = savedHostGitEnv;
      savedHostGitEnv = undefined;
      if (snapshots !== undefined) {
        restoreGitEnvSnapshot(process.env, isGitVariable, snapshots.host);
        restoreGitEnvSnapshot(GIT_ENV, isAmbientGitVariable, snapshots.gitEnv);
        restoreGitEnvSnapshot(CHECKOUT_GIT_ENV, isAmbientGitVariable, snapshots.checkoutGitEnv);
      }
    }
  };
}

export function mergeInProcessGitEnv(
  baseEnv: NodeJS.ProcessEnv,
  callEnv: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  if (callEnv !== undefined) {
    for (const [key, value] of Object.entries(callEnv)) {
      if (value === undefined) {
        delete merged[key];
      } else if (isGitVariable(key) || GIT_BEHAVIOR_KEYS.has(key)) {
        merged[key] = value;
      } else if (
        !(Object.hasOwn(GIT_ENV, key) && GIT_ENV[key] === value) &&
        process.env[key] !== value
      ) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export interface InProcessPlanResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly waits: ReadonlyArray<number>;
}

export interface InProcessPlanOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly skipWaits?: boolean;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const procFile = (name: string): string =>
  path.join(process.env["PLAN_CLI_PROC_ROOT"] || "/proc", "self", name);

const hostStatePlanDir = (): string =>
  path.join(
    process.env["XDG_STATE_HOME"] ||
      path.join(process.env["HOME"] || os.homedir(), ".local", "state"),
    "docks",
    "plan",
  );

const windowLeft = (window: PublicationWindow, now: ClockReading): number =>
  Math.floor(
    window.milliseconds -
      Math.max(
        Number(now.monotonic - window.start.monotonic) / NANOS_PER_MILLI,
        now.wall - window.start.wall,
        (now.uptime - window.start.uptime) * 1_000 + UPTIME_ALLOWANCE_MS,
      ),
  );

const readClock = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const uptime = yield* HostUptime;
  return {
    start: (): ClockReading => {
      const up = uptime.secondsUnsafe();
      const monotonic = clock.monotonicTimeNanosUnsafe();
      return { monotonic, wall: clock.currentTimeMillisUnsafe(), uptime: up };
    },
    check: (): ClockReading => ({
      monotonic: clock.monotonicTimeNanosUnsafe(),
      wall: clock.currentTimeMillisUnsafe(),
      uptime: uptime.secondsUnsafe(),
    }),
  };
});

export async function runPlanInProcess(
  context: PlanCliContext,
  args: ReadonlyArray<string>,
  options: InProcessPlanOptions = {},
): Promise<InProcessPlanResult> {
  const ownedTemps: Array<string> = [];
  const releaseGitEnv = acquireCleanHostGitEnv();
  try {
    const cwd = options.cwd ?? context.scratch;
    const baseEnv: NodeJS.ProcessEnv = { ...context.env, ...options.env };
    const hostStateDir = hostStatePlanDir();
    const stateHome = baseEnv["XDG_STATE_HOME"];
    const stateRoot =
      stateHome !== undefined && stateHome !== ""
        ? stateHome
        : (() => {
            const created = fs.mkdtempSync(path.join(os.tmpdir(), "plan-inproc-state-"));
            ownedTemps.push(created);
            return created;
          })();
    const scopedStateDir = path.join(stateRoot, "docks", "plan");
    const hostStateBuf = Buffer.from(hostStateDir, "utf8");
    const hostStatePrefix = Buffer.from(`${hostStateDir}${path.sep}`, "utf8");
    const scopedStateBuf = Buffer.from(scopedStateDir, "utf8");
    const scopedStatePrefix = Buffer.from(`${scopedStateDir}${path.sep}`, "utf8");
    const waitLogPath = baseEnv["PLAN_CLI_WAIT_LOG"];

    const remapStringPath = (file: string): string => {
      const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
      if (abs === hostStateDir) return scopedStateDir;
      if (abs.startsWith(`${hostStateDir}${path.sep}`)) {
        return path.join(scopedStateDir, abs.slice(hostStateDir.length + 1));
      }
      return abs;
    };

    const remapBufferPath = (file: Buffer): Buffer => {
      if (file.equals(hostStateBuf)) return scopedStateBuf;
      if (file.subarray(0, hostStatePrefix.length).equals(hostStatePrefix)) {
        return Buffer.concat([scopedStatePrefix, file.subarray(hostStatePrefix.length)]);
      }
      if (file.length > 0 && file[0] === 0x2f) return file;
      return Buffer.concat([Buffer.from(cwd, "utf8"), Buffer.from("/"), file]);
    };

    const remapFilePath = (file: FilePath): FilePath =>
      typeof file === "string" ? remapStringPath(file) : remapBufferPath(file);

    const ghEnvFor = (callEnv: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv => {
      const merged: NodeJS.ProcessEnv = { ...baseEnv };
      if (callEnv !== undefined) {
        if (callEnv["GH_TOKEN"] !== undefined) merged["GH_TOKEN"] = callEnv["GH_TOKEN"];
        if (callEnv["GH_ENTERPRISE_TOKEN"] !== undefined) {
          merged["GH_ENTERPRISE_TOKEN"] = callEnv["GH_ENTERPRISE_TOKEN"];
        }
      }
      return merged;
    };

    const gitEnvFor = (callEnv: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv =>
      mergeInProcessGitEnv(baseEnv, callEnv);

    const control: ProcessControl = { deadline: undefined, bound: undefined, ranOut: false };

    const timeoutFor = (callOptions: ProcessOptions): number | undefined => {
      if (callOptions.timeoutMs === undefined) return control.deadline;
      return control.deadline === undefined
        ? callOptions.timeoutMs
        : Math.min(control.deadline, callOptions.timeoutMs);
    };

    const execCommand = (
      command: string,
      commandArgs: ReadonlyArray<string>,
      callOptions: ProcessOptions,
      timeout: number | undefined,
    ): ProcessResult => {
      if (command === "gh") {
        const callCwd = callOptions.cwd ?? cwd;
        const result = invokeGhStub(commandArgs, ghEnvFor(callOptions.env), {
          input: callOptions.input,
          cwd: callCwd,
          resolvePath: (file) =>
            remapStringPath(path.isAbsolute(file) ? file : path.resolve(callCwd, file)),
        });
        return {
          status: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          error: undefined,
        };
      }
      const result = spawnSync(command, [...commandArgs], {
        cwd: callOptions.cwd ?? cwd,
        env: command === "git" ? gitEnvFor(callOptions.env) : { ...baseEnv, ...callOptions.env },
        encoding: callOptions.encoding ?? "utf8",
        input: callOptions.input,
        maxBuffer: callOptions.maxBufferBytes ?? MAX_OUTPUT_BYTES,
        timeout,
        ...(timeout === undefined ? {} : { killSignal: "SIGKILL" as const }),
        stdio: ["pipe", "pipe", "pipe"],
      });
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        error:
          result.error === undefined
            ? undefined
            : { code: errnoCode(result.error), message: result.error.message },
      };
    };

    const asSpawnError = (error: unknown): SpawnError =>
      new SpawnError({ message: errorMessage(error) });

    const runCommand = (
      command: string,
      commandArgs: ReadonlyArray<string>,
      callOptions: ProcessOptions = {},
    ): Effect.Effect<ProcessResult, SpawnError> =>
      Effect.gen(function* () {
        const window = control.bound;
        if (window === undefined) {
          return yield* Effect.try({
            try: () => execCommand(command, commandArgs, callOptions, timeoutFor(callOptions)),
            catch: asSpawnError,
          });
        }
        const readers = yield* readClock;
        return yield* Effect.try({
          try: (): ProcessResult => {
            const left = windowLeft(window, readers.check());
            if (left < 1) {
              control.ranOut = true;
              return {
                status: null,
                stdout: "",
                stderr: "",
                error: { code: "ETIMEDOUT", message: `spawnSync ${command} ETIMEDOUT` },
              };
            }
            const timeout = timeoutFor(callOptions);
            const byWindow = timeout === undefined || left < timeout;
            const result = execCommand(
              command,
              commandArgs,
              callOptions,
              byWindow ? left : timeout,
            );
            if (byWindow && result.error?.code === "ETIMEDOUT") control.ranOut = true;
            return result;
          },
          catch: asSpawnError,
        });
      });

    const processLayer = Layer.succeed(
      PlanProcess,
      PlanProcess.of({
        run: runCommand,
        runAsync: runCommand,
        runTimed: (command, commandArgs, callOptions = {}) =>
          Effect.gen(function* () {
            const readers = yield* readClock;
            const result = yield* Effect.try({
              try: () => execCommand(command, commandArgs, callOptions, timeoutFor(callOptions)),
              catch: asSpawnError,
            });
            return { result, ended: readers.start() };
          }),
        setDeadline: (ms) =>
          Effect.sync(() => {
            control.deadline = ms;
          }),
        setWindow: (window) =>
          Effect.sync(() => {
            control.bound = window;
            if (window !== undefined) control.ranOut = false;
          }),
        windowClosed: (window) =>
          Effect.gen(function* () {
            const readers = yield* readClock;
            return control.ranOut || windowLeft(window, readers.check()) < 1;
          }),
        runStartingBy: (window, command, commandArgs, callOptions = {}) =>
          Effect.gen(function* () {
            const readers = yield* readClock;
            return yield* Effect.try({
              try: () => {
                if (windowLeft(window, readers.check()) < 1) {
                  throw new LateStartError({
                    message: `${command} did not start: its publication window had closed`,
                  });
                }
                return execCommand(command, commandArgs, callOptions, timeoutFor(callOptions));
              },
              catch: (error) => (error instanceof LateStartError ? error : asSpawnError(error)),
            });
          }),
      }),
    );

    const procCwd = procFile("cwd");
    const procCmdline = procFile("cmdline");
    const filesLayer = Layer.succeed(
      PlanFiles,
      PlanFiles.of({
        entry: (file) => PlanFiles.direct.entry(remapBufferPath(file)),
        lstat: (file) => PlanFiles.direct.lstat(remapFilePath(file)),
        readDirNames: (file) => PlanFiles.direct.readDirNames(remapFilePath(file)),
        readBytes: (file) =>
          file === procCmdline ? Effect.undefined : PlanFiles.direct.readBytes(remapFilePath(file)),
        regularFileBytes: (file) => PlanFiles.direct.regularFileBytes(remapFilePath(file)),
        readBounded: (file, limit) => PlanFiles.direct.readBounded(remapFilePath(file), limit),
        fileBlobId: (file, format) => PlanFiles.direct.fileBlobId(remapFilePath(file), format),
        folderIdentity: (file) => PlanFiles.direct.folderIdentity(remapFilePath(file)),
        folderEntryCount: (file) => PlanFiles.direct.folderEntryCount(remapFilePath(file)),
        linkTarget: (file) =>
          file === procCwd
            ? Effect.succeed(Buffer.from(cwd, "utf8"))
            : PlanFiles.direct.linkTarget(remapFilePath(file)),
        symlink: (target, dest) => PlanFiles.direct.symlink(target, remapStringPath(dest)),
        scratchFolder: (label) =>
          fileOperation(() => {
            fs.mkdirSync(stateRoot, { recursive: true });
            const created = fs.mkdtempSync(path.join(stateRoot, `${label}-`));
            ownedTemps.push(created);
            return created;
          }),
        dispatchCosts: () => Effect.succeed([]),
        makeTempDir: (prefix) => PlanFiles.direct.makeTempDir(remapStringPath(prefix)),
        removeEmptyDir: (file) => PlanFiles.direct.removeEmptyDir(remapFilePath(file)),
        removeFolder: (file) => PlanFiles.direct.removeFolder(remapFilePath(file)),
        ensurePrivateDirectory: (file) =>
          PlanFiles.direct.ensurePrivateDirectory(remapFilePath(file)),
        writeFile: (file, data, mode) =>
          PlanFiles.direct.writeFile(remapFilePath(file), data, mode),
        writeBytes: (file, data, mode) =>
          PlanFiles.direct.writeBytes(remapFilePath(file), data, mode),
        rename: (from, to) => PlanFiles.direct.rename(remapFilePath(from), remapFilePath(to)),
        chmod: (file, mode) => PlanFiles.direct.chmod(remapFilePath(file), mode),
        readFile: (file) => PlanFiles.direct.readFile(remapFilePath(file)),
        createExclusive: (file, data, mode) =>
          PlanFiles.direct.createExclusive(remapStringPath(file), data, mode),
        remove: (file) => PlanFiles.direct.remove(remapFilePath(file)),
      }),
    );

    const waits: Array<number> = [];
    const waitsLayer = Layer.succeed(
      PlanWaits,
      PlanWaits.of({
        sleep: (milliseconds: number) =>
          options.skipWaits === true
            ? fileOperation(() => {
                waits.push(milliseconds);
                if (waitLogPath) fs.appendFileSync(waitLogPath, `${milliseconds}\n`);
              })
            : Effect.sleep(Duration.millis(milliseconds)),
      }),
    );

    const repositoryLayer = Layer.succeed(
      PlanRepository,
      PlanRepository.of({ current: undefined, target: undefined }),
    );

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    const outputService = {
      writeOut: (text: string | Uint8Array): void => {
        stdoutChunks.push(typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text));
      },
      writeError: (text: string | Uint8Array): void => {
        stderrChunks.push(typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text));
      },
    };

    const servicesLayer = Layer.mergeAll(processLayer, filesLayer, waitsLayer, repositoryLayer);

    const status = await Effect.runPromise(
      runPlanWithServices(args).pipe(
        Effect.provideService(PlanOutput, outputService),
        Effect.provide(servicesLayer),
      ),
    );
    return {
      status,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
      waits,
    };
  } finally {
    releaseGitEnv();
    for (const dir of ownedTemps) removeTree(dir);
  }
}

export async function editPlanInProcess(
  context: PlanCliContext,
  number: number,
  transform: (text: string) => string = (text) => text,
): Promise<InProcessPlanResult> {
  const exported = await runPlanInProcess(context, ["export", String(number)]);
  if (exported.status !== 0) {
    throw new Error(`export #${number} failed: ${exported.stderr}`);
  }
  const file = exported.stdout.trim();
  fs.writeFileSync(file, transform(fs.readFileSync(file, "utf8")));
  return runPlanInProcess(context, ["edit", String(number), "--file", file]);
}
