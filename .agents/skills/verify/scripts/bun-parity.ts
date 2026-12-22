import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { bin as packageBin, version } from "../../../../package.json" with { type: "json" };

const REPO = realpathSync(join(import.meta.dirname, "../../../.."));
const BUNDLE = join(REPO, "cli/dist/docks-kit.js");
const SOURCE = join(REPO, "cli/src/main.ts");
const RUN_FLAGS = ["--no-env-file", "--no-install"];
const HELP = "docks-kit <subcommand> [flags]";
const CASES = [
  [["--version"], 0, version],
  [["-v"], 0, version],
  [["--", "--version"], 0, version],
  [["--", "--", "--version"], 1, 'Unexpected positional argument: "--version"', HELP],
  [["docs", "--", "--version"], 2, "Unknown topic '--version'"],
  [["--ultrafast", "--version", "--fast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["--version", "--fast", "--ultrafast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["-v", "--fast", "--ultrafast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["--help"], 0, HELP],
  [["docs", "install"], 0, "# Installing docks-kit"],
  [["sync", "--dry-run"], 0, "--- Sync complete ---"],
  [
    ["toolchain", "ensure", "bun", "--dry-run"],
    0,
    `[dry-run] bun present (${process.versions["bun"] ?? ""})`,
  ],
  [["sync", "omp", "--dry-run"], 1, 'Unexpected positional argument: "omp"'],
  [["sync", "--dry-run", "--prune"], 2, "unknown flag --prune for 'sync'"],
] as const;

type Candidate = readonly [name: string, command: string, prefix: readonly string[]];

const PARALLELISM = Math.max(2, Math.min(8, availableParallelism()));
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_TERM_GRACE_MS = 200;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
const POLL_INTERVAL_MS = 15;

type VerifierSignal = "SIGINT" | "SIGTERM";

interface RunOutput {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

interface ActiveChildHandle {
  readonly pid: number | undefined;
  readonly settled: Promise<void>;
  readonly stop: () => Promise<void>;
}

interface VerifierControllerOptions {
  readonly termGraceMs?: number;
  readonly killConfirmMs?: number;
}

export class VerifierStopped extends Error {
  constructor(
    readonly signal: VerifierSignal,
    readonly exitCode: number,
  ) {
    super(`stopped by ${signal}`);
  }
}

export class VerifierController {
  readonly termGraceMs: number;
  readonly killConfirmMs: number;
  private readonly abortController = new AbortController();
  private readonly children = new Set<ActiveChildHandle>();
  private stoppedError: VerifierStopped | undefined;
  private drainPromise: Promise<void> | undefined;

  constructor(options: VerifierControllerOptions = {}) {
    this.termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
    this.killConfirmMs = options.killConfirmMs ?? DEFAULT_KILL_CONFIRM_MS;
  }

  get aborted(): boolean {
    return this.abortController.signal.aborted;
  }

  get exitCode(): number | undefined {
    return this.stoppedError?.exitCode;
  }

  get reason(): VerifierStopped | undefined {
    return this.stoppedError;
  }

  get activeCount(): number {
    return this.children.size;
  }

  throwIfAborted(): void {
    if (this.stoppedError !== undefined) throw this.stoppedError;
  }

  register(handle: ActiveChildHandle): () => void {
    this.children.add(handle);
    if (this.aborted) {
      void handle.stop();
    }
    return () => {
      this.children.delete(handle);
    };
  }

  cancel(signal: VerifierSignal): Promise<void> {
    if (this.stoppedError === undefined) {
      const exitCode = signal === "SIGINT" ? 130 : 143;
      this.stoppedError = new VerifierStopped(signal, exitCode);
      this.abortController.abort(this.stoppedError);
    }
    return this.shutdown();
  }

  async shutdown(): Promise<void> {
    if (this.drainPromise !== undefined) {
      await this.drainPromise;
    }
    if (this.children.size === 0) return;
    const run = (async () => {
      while (this.children.size > 0) {
        const snapshot = [...this.children];
        await Promise.allSettled(
          snapshot.map(async (handle) => {
            await handle.stop();
            await handle.settled;
          }),
        );
        if (snapshot.every((handle) => this.children.has(handle))) break;
      }
    })();
    this.drainPromise = run;
    try {
      await run;
    } finally {
      if (this.drainPromise === run) {
        this.drainPromise = undefined;
      }
    }
  }

  installSignalHandlers(onSignal?: (signal: VerifierSignal) => void): () => void {
    const listeners = new Map<VerifierSignal, () => void>();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const listener = () => {
        void this.cancel(signal);
        onSignal?.(signal);
      };
      listeners.set(signal, listener);
      process.on(signal, listener);
    }
    return () => {
      for (const [signal, listener] of listeners) {
        process.off(signal, listener);
      }
    };
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function sendGroupSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") {
        return;
      }
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

async function waitUntil(
  check: () => boolean,
  waitEvent: Promise<void> | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (check()) return true;
  if (timeoutMs <= 0) return check();
  const deadline = Date.now() + timeoutMs;
  let eventPending = waitEvent !== undefined;
  if (waitEvent !== undefined) {
    void waitEvent.then(() => {
      eventPending = false;
    });
  }
  while (true) {
    if (check()) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return check();
    const step = Math.min(POLL_INTERVAL_MS, remaining);
    await new Promise<void>((done) => {
      let finished = false;
      const onDone = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(t);
        done();
      };
      const t = setTimeout(onDone, step);
      t.unref?.();
      if (eventPending && waitEvent !== undefined) {
        void waitEvent.then(onDone);
      }
    });
  }
}

export function runAsync(
  command: string,
  args: readonly string[],
  expected: number,
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
  timeout = 15_000,
  maxBuffer = DEFAULT_MAX_BUFFER,
  controller?: VerifierController,
): Promise<RunOutput> {
  if (controller?.aborted) {
    return Promise.reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
  }
  const { promise, resolve, reject } = Promise.withResolvers<RunOutput>();
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let settled = false;
  let terminating = false;
  let terminationReason: unknown;
  let exited = false;
  let closed = false;
  const exitGate = Promise.withResolvers<void>();
  const closeGate = Promise.withResolvers<void>();
  const settledGate = Promise.withResolvers<void>();
  let stopPromise: Promise<void> | undefined;
  const call = `${command} ${args.join(" ")} in ${cwd}`;

  const isGone = (): boolean =>
    exited && (child.pid === undefined || !isProcessGroupAlive(child.pid));

  const stopChild = (): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise;
    stopPromise = (async () => {
      const termGraceMs = controller?.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
      const killConfirmMs = controller?.killConfirmMs ?? DEFAULT_KILL_CONFIRM_MS;
      if (!isGone()) {
        sendGroupSignal(child, "SIGTERM");
        await waitUntil(isGone, exitGate.promise, termGraceMs);
      }
      if (!isGone()) {
        sendGroupSignal(child, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        await waitUntil(isGone, exitGate.promise, killConfirmMs);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      if (!closed) {
        await waitUntil(() => closed, closeGate.promise, 100);
      }
    })();
    return stopPromise;
  };

  const finishReject = (reason: unknown): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unregister?.();
    settledGate.resolve();
    reject(reason);
  };

  const triggerStop = (reason: unknown): Promise<void> => {
    if (settled) return stopPromise ?? Promise.resolve();
    if (terminationReason === undefined) {
      terminationReason = reason;
    }
    terminating = true;
    clearTimeout(timer);
    child.stdout?.pause();
    child.stderr?.pause();
    const stopping = stopChild();
    void stopping.then(() => {
      finishReject(terminationReason);
    });
    return stopping;
  };

  const timer = setTimeout(() => {
    if (settled || terminating) return;
    void triggerStop(new Error(`${call}: timed out after ${timeout} ms`));
  }, timeout);

  const unregister = controller?.register({
    pid: child.pid,
    settled: settledGate.promise,
    stop: () => triggerStop(controller.reason ?? new VerifierStopped("SIGTERM", 143)),
  });

  const failOverflow = (): void => {
    if (settled || terminating) return;
    const overflow = Object.assign(new Error(`spawn ${command} ENOBUFS`), { code: "ENOBUFS" });
    void triggerStop(new Error(`${call}: ${overflow.message}`, { cause: overflow }));
  };

  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stdout.on("data", (chunk: Buffer) => {
    if (settled || terminating) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxBuffer) {
      failOverflow();
      return;
    }
    stdoutChunks.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (settled || terminating) return;
    stderrBytes += chunk.length;
    if (stderrBytes > maxBuffer) {
      failOverflow();
      return;
    }
    stderrChunks.push(chunk);
  });
  child.on("exit", () => {
    exited = true;
    exitGate.resolve();
  });
  child.on("error", (error) => {
    exited = true;
    closed = true;
    exitGate.resolve();
    closeGate.resolve();
    if (terminating) return;
    finishReject(new Error(`${call}: ${error.message}`, { cause: error }));
  });
  child.on("close", (status, signal) => {
    exited = true;
    closed = true;
    exitGate.resolve();
    closeGate.resolve();
    if (settled || terminating) return;
    settled = true;
    clearTimeout(timer);
    unregister?.();
    settledGate.resolve();
    const stdout = Buffer.concat(stdoutChunks);
    const stderr = Buffer.concat(stderrChunks);
    if (signal === null && status === expected) {
      resolve({ stdout, stderr });
      return;
    }
    const reason = signal ? `signal ${signal}` : `exit ${status}`;
    reject(
      new Error(
        `${call}: ${reason}, expected exit ${expected}\n${stdout.toString()}${stderr.toString()}`,
      ),
    );
  });
  return promise;
}

function unwrapSettled<T>(entry: PromiseSettledResult<T>): T {
  if (entry.status === "rejected") throw entry.reason;
  return entry.value;
}

export async function compareCase(
  [args, status, marker, help]:
    | readonly [readonly string[], number, string]
    | readonly [readonly string[], number, string, string],
  candidates: readonly [Candidate, ...Candidate[]],
  exec: (candidate: Candidate, args: readonly string[], status: number) => Promise<RunOutput>,
  expectedVersion = version,
): Promise<void> {
  const start = (candidate: Candidate): Promise<RunOutput> => {
    try {
      return exec(candidate, args, status);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const [sourceSettled, ...otherSettled] = await Promise.allSettled(candidates.map(start));
  const source = unwrapSettled(sourceSettled);
  const output = status === 0 ? "stdout" : "stderr";
  const label = `${candidates[0][0]} ${args.join(" ")}`;
  if (marker === expectedVersion) {
    assert.equal(source.stdout.toString(), `${expectedVersion}\n`, label);
    assert.equal(source.stderr.length, 0, label);
  } else if (!source[output].includes(marker)) {
    throw new Error(`${label}: missing ${JSON.stringify(marker)} on ${output}`);
  }
  if (help !== undefined) assert.ok(source.stdout.includes(help), label);
  for (let index = 0; index < otherSettled.length; index += 1) {
    const [name] = candidates[index + 1];
    const result = unwrapSettled(otherSettled[index]);
    for (const stream of ["stdout", "stderr"] as const) {
      if (!source[stream].equals(result[stream])) {
        throw new Error(`${name} ${args.join(" ")}: ${stream} differs from source`);
      }
    }
  }
}

export async function runPool<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
  controller?: VerifierController,
): Promise<void> {
  const errors: Array<unknown> = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLELISM, items.length) }, async () => {
      while (next < items.length) {
        if (controller?.aborted) break;
        const index = next++;
        try {
          await work(items[index]);
        } catch (error) {
          errors[index] = error;
        }
      }
    }),
  );
  controller?.throwIfAborted();
  for (const error of errors) {
    if (error !== undefined) throw error;
  }
}

const CHECKOUTS = [
  ["changed", "sync", 0],
  ["changed", "sync", 37],
  ["changed", "--no-sync", 0],
  ["changed", "plugin-only", 0],
  ["changed", "stale-lock", 1],
  ["current", "--no-sync", 0],
  ["current", "plugin-only", 0],
  ["changed", "missing-bun", 1],
  ["current", "missing-bun", 1],
  ["changed", "missing-bun", 1, "symlink"],
  ["current", "missing-bun", 1, "symlink"],
  ["changed", "missing-bun", 1, "hardlink"],
  ["current", "missing-bun", 1, "hardlink"],
  ["current", "entry-alias", 1],
  ["changed", "pulled-alias", 1],
  ["source-only", "pulled-alias", 1],
  ["changed", "unlaunchable-bun", 1],
] as const;

const GIT = `#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  if [ -e "$EVENTS" ]; then echo recursive >> "$EVENTS"; exit 1; fi
  echo update >> "$EVENTS"
  exit 0
fi
[ "$1" = -C ] && [ "$2" = "$DOCKS_KIT_HOME" ] || exit 1
shift 2
cd "$DOCKS_KIT_HOME"
case "$# $*" in
  "3 --no-optional-locks status --porcelain") ;;
  "4 rev-parse --abbrev-ref --symbolic-full-name @{u}") echo origin/main ;;
  "2 rev-parse HEAD") if [ -f .git/next.ts ]; then echo 1111111; else echo 2222222; fi ;;
  "2 pull --ff-only")
    echo pull >> "$EVENTS"
    if [ -f .git/next.json ]; then /bin/mv .git/next.json package.json; fi
    if [ -f .git/next.ts ]; then /bin/mv .git/next.ts cli/src/main.ts; fi ;;
  "3 rev-list --count 1111111..2222222") echo 1 ;;
  "4 diff --name-only 1111111 2222222")
    if [ -f .git/source-only ]; then echo cli/src/main.ts; else echo package.json; fi ;;
  *) echo unexpected-git >> "$EVENTS"; exit 1 ;;
esac
`;

const EXTERNAL_BUN = `#!/bin/sh
set -eu
if [ "$#" -eq 2 ] && [ "$1" = install ] && [ "$2" = --frozen-lockfile ] && [ "$(pwd)" = "$DOCKS_KIT_HOME" ]; then
  echo frozen >> "$EVENTS"
elif [ "$#" -eq 2 ] && [ "$1" = "$DOCKS_KIT_HOME/cli/src/main.ts" ] && [ "$2" = sync ]; then
  echo source >> "$EVENTS"
else
  echo unexpected-bun >> "$EVENTS"
  exit 1
fi
exec "$PARITY_RUNTIME" "$@"
`;

const UNLAUNCHABLE_BUN = '#!/no-docks-kit-interpreter\necho unexpected-bun >> "$EVENTS"\nexit 1\n';

function syncEntry(phase: string, status: number): string {
  return `import { appendFileSync } from "node:fs";
appendFileSync(process.env.EVENTS, JSON.stringify(["${phase}", process.cwd(), ...process.argv.slice(1)]) + "\\n");
process.exit(${status});
`;
}

function writeExecutableEntry(entry: string): void {
  writeFileSync(entry, `#!${process.execPath}\n${syncEntry("current", 37)}`, { mode: 0o755 });
}

function recordFullSync(home: string): void {
  const configRoot = join(home, ".omp");
  const agentDir = join(configRoot, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, ".docks-kit-full-sync.json"),
    JSON.stringify({ version: 1, agentDir, configRoot, dataRoot: configRoot }),
  );
}

function assertBunRecovery(stdout: Buffer, stderr: Buffer, label: string): void {
  assert.match(stderr.toString(), /Bun.*PATH|PATH.*Bun/, label);
  assert.doesNotMatch(stdout.toString(), /unknown command/i, label);
  assert.doesNotMatch(stderr.toString(), /unknown command/i, label);
}

async function checkCheckout(
  root: string,
  [name, command, prefix]: Candidate,
  [head, mode, status, alias]: (typeof CHECKOUTS)[number],
  controller?: VerifierController,
): Promise<void> {
  const label = `${name}-${head}-${mode}-${status}${alias ? `-${alias}` : ""}`;
  const dir = mkdtempSync(join(root, `${label}-`));
  const cwd = join(dir, "unrelated");
  const home = join(dir, "home");
  const kit = join(dir, "kit checkout");
  const bin = join(dir, "bin");
  const entry = join(kit, "cli/src/main.ts");
  const events = join(dir, "events");
  const env = {
    HOME: home,
    DOCKS_KIT_HOME: kit,
    PATH: bin,
    TMPDIR: dir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    EVENTS: events,
  };
  for (const folder of [cwd, home, bin, join(kit, ".git"), join(kit, "cli/src")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(bin, "git"), GIT, { mode: 0o755 });
  symlinkSync("/bin/sh", join(bin, "sh"));
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho unexpected-npm >> "$EVENTS"\nexit 1\n', {
    mode: 0o755,
  });
  if (mode !== "plugin-only") recordFullSync(home);

  const manifest = { name: "docks-kit", version: "1.0.0" };
  if (mode === "entry-alias") {
    writeExecutableEntry(entry);
    linkSync(entry, join(bin, "bun"));
  } else {
    writeFileSync(entry, syncEntry("before", 19));
  }
  const expected = ["update", "pull"];
  const bun = join(bin, "bun");
  const external = name === "native" && head === "changed" && mode !== "missing-bun";
  if (mode === "pulled-alias") {
    writeFileSync(bun, '#!/bin/sh\necho unexpected-bun >> "$EVENTS"\nexit 1\n', { mode: 0o755 });
    symlinkSync(bun, join(kit, ".git/next.ts"));
    if (head === "source-only") writeFileSync(join(kit, ".git/source-only"), "");
  } else if (mode === "unlaunchable-bun") {
    writeFileSync(bun, UNLAUNCHABLE_BUN, { mode: 0o755 });
  } else if (external) {
    writeFileSync(bun, EXTERNAL_BUN, { mode: 0o755 });
    expected.push("frozen");
  }
  if (head === "changed") {
    const dependencies: Record<string, string> = {};
    const dependency = (pkg: string) => {
      mkdirSync(join(kit, pkg));
      writeFileSync(join(kit, pkg, "package.json"), JSON.stringify({ ...manifest, name: pkg }));
      dependencies[pkg] = `file:./${pkg}`;
    };
    dependency("local");
    writeFileSync(join(kit, "package.json"), JSON.stringify({ ...manifest, dependencies }));
    await runAsync(
      process.execPath,
      ["install", "--lockfile-only", "--ignore-scripts"],
      0,
      {
        cwd: kit,
        env,
      },
      15_000,
      DEFAULT_MAX_BUFFER,
      controller,
    );
    if (mode === "stale-lock") dependency("extra");
    writeFileSync(
      join(kit, ".git/next.json"),
      JSON.stringify({
        ...manifest,
        version: "1.0.1",
        dependencies,
        scripts: { postinstall: 'echo install >> "$EVENTS"' },
      }),
    );
    if (mode !== "pulled-alias")
      writeFileSync(join(kit, ".git/next.ts"), syncEntry("after", status));
    if (status !== 1) expected.push("install");
  } else {
    writeFileSync(join(kit, "package.json"), JSON.stringify(manifest));
  }
  if (mode === "sync") {
    if (external) expected.push("source");
    expected.push(JSON.stringify(["after", cwd, entry, "sync"]));
  }

  if (alias === "symlink") symlinkSync(command, join(bin, "bun"));
  if (alias === "hardlink") linkSync(command, join(bin, "bun"));
  const args = [...prefix, "update"];
  if (mode === "--no-sync") args.push(mode);
  const { stdout, stderr } = await runAsync(
    command,
    args,
    status,
    {
      cwd,
      env: external ? { ...env, PARITY_RUNTIME: process.execPath } : env,
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  assert.equal(readFileSync(events, "utf8"), `${expected.join("\n")}\n`, label);
  if (mode === "unlaunchable-bun") {
    assert.match(stderr.toString(), /ENOENT|no such file/i, label);
    assert.ok(stderr.includes("bun install --frozen-lockfile"), label);
    assert.ok(stderr.includes(kit), label);
  }
  if (mode === "missing-bun" || mode === "entry-alias" || mode === "pulled-alias") {
    assertBunRecovery(stdout, stderr, label);
    if (mode === "pulled-alias") assert.ok(stderr.includes(entry), label);
    if (head === "changed") {
      assert.ok(stderr.includes("bun install --frozen-lockfile"), label);
      assert.ok(stderr.includes(kit), label);
    } else {
      assert.ok(stderr.includes("'docks-kit sync'"), label);
    }
  }
  if (mode === "stale-lock")
    assert.ok(stderr.includes("bun install --frozen-lockfile' failed"), label);
  if (mode === "--no-sync") assert.ok(stdout.includes("Run: docks-kit sync"), label);
  if (mode === "plugin-only") assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
}

const PACKAGE_UPDATES = [
  ["npm", "sync", 0],
  ["npm", "sync", 37],
  ["npm", "--no-sync", 0],
  ["npm", "plugin-only", 0],
  ["npm", "directory-entry", 1],
  ["bun", "sync", 0],
  ["bun", "sync", 37],
  ["bun", "--no-sync", 0],
  ["npm", "retargeted-bun", 1],
  ["npm", "renamed-bun", 1],
  ["npm", "rewritten-bun", 1],
  ["npm", "unlaunchable-bun", 1],
  ["npm", "retained-entry", 1],
  ["npm", "previous-entry", 1],
  ["npm", "changed-bin", 1],
  ["npm", "selected-entry", 1],
  ["npm", "removed-home", 37],
] as const;

const CURRENT_PACKAGES = [
  ["npm", "direct", "sync", 1],
  ["npm", "symlink", "sync", 1],
  ["npm", "hardlink", "sync", 1],
  ["npm", "external", "sync", 37],
  ["npm", "symlink", "--no-sync", 0],
  ["npm", "hardlink", "plugin-only", 0],
  ["bun", "direct", "sync", 1],
  ["bun", "symlink", "sync", 1],
  ["bun", "hardlink", "sync", 1],
  ["bun", "symlink", "--no-sync", 1],
  ["bun", "image", "sync", 1],
  ["bun", "retargeted-entry", "sync", 1],
  ["bun", "relative", "sync", 1],
  ["bun", "unlaunchable", "sync", 1],
  ["bun", "unlaunchable", "--no-sync", 1],
  ["bun", "manager-exit", "sync", 1],
  ["bun", "external", "sync", 37],
] as const;

const GLOBAL_MANAGER = `#!/bin/sh
set -eu
manager=\${0##*/}
case "$manager $# $*" in
  "npm 4 install -g --prefer-online docks-kit@latest"|"bun 4 add -g --no-cache docks-kit@latest")
    echo "$manager update" >> "$EVENTS"
    if [ "$DOCKS_KIT_HOME" = "$PARITY_GLOBAL/node_modules/docks-kit" ]; then
      if [ -f "$DOCKS_KIT_HOME/next.json" ]; then
        /bin/mv "$DOCKS_KIT_HOME/next.json" "$DOCKS_KIT_HOME/package.json"
        echo retargeted-entry >> "$EVENTS"
      fi
      exit 0
    fi
    if [ -f "$DOCKS_KIT_HOME/remove-home" ]; then
      /bin/mv "$DOCKS_KIT_HOME" "$DOCKS_KIT_HOME.old"
      exit 0
    fi
    /bin/mv "$DOCKS_KIT_HOME/docks-kit" "$DOCKS_KIT_HOME/previous"
    if [ -f "$DOCKS_KIT_HOME/next.json" ]; then
      /bin/mv "$DOCKS_KIT_HOME/next.json" "$DOCKS_KIT_HOME/package.json"
      echo changed-bin >> "$EVENTS"
    fi
    if [ -f "$DOCKS_KIT_HOME/replacement" ]; then
      /bin/mv "$DOCKS_KIT_HOME/replacement" "$DOCKS_KIT_HOME/docks-kit"
      echo replaced >> "$EVENTS"
    elif [ -f "$DOCKS_KIT_HOME/renamed-bun" ]; then
      /bin/mv "$DOCKS_KIT_HOME/renamed-bun" "$PARITY_BUN"
      echo renamed-bun >> "$EVENTS"
    elif [ -f "$DOCKS_KIT_HOME/rewritten-bun" ]; then
      /bin/cat "$DOCKS_KIT_HOME/rewritten-bun" > "$PARITY_BUN"
      echo rewritten-bun >> "$EVENTS"
    fi ;;
  "npm 2 root -g")
    echo "npm root" >> "$EVENTS"
    printf '%s/node_modules\\n' "$PARITY_GLOBAL" ;;
  "bun 3 pm -g ls")
    echo "bun root" >> "$EVENTS"
    printf '%s node_modules (1)\\n' "$PARITY_GLOBAL" ;;
  "bun 2 $PARITY_ENTRY sync")
    echo runtime >> "$EVENTS"
    exec "$PARITY_RUNTIME" "$@" ;;
  *) echo "unexpected $manager $*" >> "$EVENTS"; exit 1 ;;
esac
`;

function packageFixture(root: string, manager: "npm" | "bun", label: string) {
  const dir = mkdtempSync(join(root, `${label}-`));
  const cwd = join(dir, "unrelated");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const bun = join(bin, "bun");
  const globalDir = join(dir, manager === "bun" ? ".bun" : "npm");
  const kit = join(globalDir, "node_modules/docks-kit");
  const events = join(dir, "events");
  for (const folder of [cwd, home, bin, kit]) mkdirSync(folder, { recursive: true });
  symlinkSync("/bin/sh", join(bin, "sh"));
  writeFileSync(join(bin, "npm"), GLOBAL_MANAGER, { mode: 0o755 });
  const env = {
    HOME: home,
    DOCKS_KIT_HOME: kit,
    PATH: bin,
    TMPDIR: dir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    EVENTS: events,
    PARITY_GLOBAL: globalDir,
  };
  return { dir, cwd, kit, bin, bun, events, env };
}

async function checkCurrentPackage(
  root: string,
  native: string,
  [manager, target, mode, status]: (typeof CURRENT_PACKAGES)[number],
  controller?: VerifierController,
): Promise<void> {
  const label = `native-${manager}-current-${target}-${mode}`;
  const { dir, cwd, kit, bin, bun, events, env } = packageFixture(root, manager, label);
  if (mode !== "plugin-only") recordFullSync(env.HOME);
  const file = target === "direct" ? "bun" : "current entry.js";
  const entry = join(kit, file);
  const manifest = (path: string) =>
    JSON.stringify({ name: "docks-kit", version: "1.0.0", bin: { "docks-kit": path } });
  writeFileSync(join(kit, "package.json"), manifest(file));
  writeExecutableEntry(entry);
  writeFileSync(events, "");
  const expected: string[] = [];
  if (target === "direct") env.PATH = `${kit}:${bin}`;
  if (target === "symlink") symlinkSync(entry, bun);
  if (target === "hardlink") linkSync(entry, bun);
  if (target === "image") linkSync(native, bun);
  if (target === "relative") {
    writeFileSync(bun, '#!/bin/sh\necho unexpected-bun >> "$EVENTS"\nexit 1\n', { mode: 0o755 });
    env.PATH = "../bin";
  }
  if (target === "unlaunchable") {
    writeFileSync(bun, "#!/no-docks-kit-interpreter\nexit 1\n", { mode: 0o755 });
  }
  if (target === "manager-exit") {
    writeFileSync(bun, '#!/bin/sh\necho manager >> "$EVENTS"\nexit 41\n', { mode: 0o755 });
    expected.push("manager");
  }
  if (target === "external" || target === "retargeted-entry") {
    const runtime = join(dir, "bun");
    writeFileSync(runtime, GLOBAL_MANAGER, { mode: 0o755 });
    symlinkSync(runtime, bun);
    if (target === "retargeted-entry") {
      symlinkSync(runtime, join(kit, "manager"));
      writeFileSync(join(kit, "next.json"), manifest("manager"));
      expected.push("bun update", "retargeted-entry");
    }
  }
  if (manager === "npm" || target === "external") {
    expected.push(`${manager} update`, `${manager} root`);
  }
  if (target === "external") {
    expected.push("runtime", JSON.stringify(["current", cwd, entry, "sync"]));
  }

  const args = mode === "--no-sync" ? ["update", mode] : ["update"];
  const { stdout, stderr } = await runAsync(
    native,
    args,
    status,
    {
      cwd,
      env: {
        ...env,
        PARITY_ENTRY: entry,
        PARITY_RUNTIME: target === "external" ? process.execPath : undefined,
      },
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  assert.equal(
    readFileSync(events, "utf8"),
    expected.length ? `${expected.join("\n")}\n` : "",
    label,
  );
  if (target === "manager-exit") {
    assert.ok(
      stderr.includes("global package update failed (bun add -g --no-cache docks-kit@latest)"),
      label,
    );
    assert.ok(!stderr.includes("PATH"), label);
  } else if (status === 1) {
    assertBunRecovery(stdout, stderr, label);
    const retry = mode === "--no-sync" ? "'docks-kit update --no-sync'" : "'docks-kit update'";
    assert.ok(stderr.includes(manager === "npm" ? "'docks-kit sync'" : retry), label);
    if (target === "relative") assert.ok(stderr.includes("absolute"), label);
    if (target === "unlaunchable") {
      assert.ok(stderr.includes(bun), label);
      assert.match(stderr.toString(), /ENOENT|no such file/i, label);
    }
  }
  if (manager === "npm") assert.ok(stdout.includes("Already at the latest version"), label);
  if (mode === "--no-sync" && status === 0)
    assert.ok(stdout.includes("Run: docks-kit sync"), label);
  if (mode === "plugin-only") assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
}

async function checkPackageUpdate(
  root: string,
  native: string,
  [manager, mode, status]: (typeof PACKAGE_UPDATES)[number],
  controller?: VerifierController,
): Promise<void> {
  const label = `native-${manager}-${mode}-${status}`;
  const { dir, cwd, kit, bin, bun, events, env } = packageFixture(root, manager, label);
  if (mode !== "plugin-only") recordFullSync(env.HOME);
  const command = join(kit, "docks-kit");
  const globalDir = join(dir, "selected global");
  const updated = join(globalDir, "node_modules/docks-kit");
  const file = "fresh entry.js";
  const entry = join(updated, file);
  mkdirSync(updated, { recursive: true });
  linkSync(native, command);
  const oldManifest = (script: string) =>
    JSON.stringify({ name: "docks-kit", version: "1.0.0", bin: script });
  const original = "original entry.js";
  const retained = mode === "retained-entry" || mode === "previous-entry";
  writeFileSync(join(kit, "package.json"), oldManifest(retained ? original : "docks-kit"));
  writeFileSync(
    join(updated, "package.json"),
    JSON.stringify({ name: "docks-kit", version: "1.0.1", bin: { "docks-kit": file } }),
  );
  if (mode === "removed-home" || mode === "unlaunchable-bun")
    writeFileSync(join(kit, "remove-home"), "");
  const expected = [`${manager} update`];
  if (mode === "directory-entry") {
    mkdirSync(entry);
  } else if (mode === "selected-entry") {
    writeExecutableEntry(entry);
    symlinkSync(entry, bun);
  } else {
    writeFileSync(
      entry,
      `if (process.env.DOCKS_KIT_HOME !== import.meta.dirname) throw new Error("stale kit home");\n${syncEntry("after", status)}`,
    );
  }
  if (retained || mode === "changed-bin") {
    const previous = join(kit, original);
    writeExecutableEntry(previous);
    symlinkSync(previous, bun);
    if (mode !== "retained-entry") {
      writeFileSync(
        join(kit, "next.json"),
        oldManifest(mode === "previous-entry" ? "previous" : original),
      );
      expected.push("changed-bin");
    }
  } else if (mode === "retargeted-bun") {
    symlinkSync(command, bun);
    writeFileSync(join(kit, "replacement"), '#!/bin/sh\necho replacement >> "$EVENTS"\nexit 1\n', {
      mode: 0o755,
    });
    expected.push("replaced");
  } else if (mode === "renamed-bun" || mode === "rewritten-bun") {
    const shim = (phase: "original" | "replaced") =>
      `#!/bin/sh\necho ${phase} >> "$EVENTS"\nexit 1\n`;
    writeFileSync(bun, shim("original"), { mode: 0o755 });
    writeFileSync(join(kit, mode), shim("replaced"), { mode: 0o755 });
    if (mode === "rewritten-bun") {
      const old = new Date("2000-01-01T00:00:00Z");
      utimesSync(bun, old, old);
    }
    expected.push(mode);
  } else if (mode === "unlaunchable-bun") {
    writeFileSync(bun, UNLAUNCHABLE_BUN, { mode: 0o755 });
  } else if (mode !== "selected-entry") {
    linkSync(join(bin, "npm"), bun);
  }
  expected.push(`${manager} root`);
  const beforeRewrite = mode === "rewritten-bun" ? statSync(bun) : undefined;

  const args = mode === "--no-sync" ? ["update", mode] : ["update"];
  const { stdout, stderr } = await runAsync(
    command,
    args,
    status,
    {
      cwd,
      env: {
        ...env,
        PARITY_GLOBAL: globalDir,
        PARITY_ENTRY: entry,
        PARITY_BUN: bun,
        PARITY_RUNTIME: mode === "sync" || mode === "removed-home" ? process.execPath : undefined,
      },
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  if (mode === "sync" || mode === "removed-home") {
    expected.push("runtime", JSON.stringify(["after", cwd, entry, "sync"]));
  } else {
    assert.ok(stdout.includes("Installed 1.0.1 in the selected global package root."), label);
    if (mode === "--no-sync") assert.ok(stdout.includes("Run: docks-kit sync"), label);
    if (mode === "plugin-only")
      assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
    const advice = status === 1 ? stderr : stdout;
    assert.ok(advice.includes("DOCKS_KIT_HOME"), label);
    assert.ok(advice.includes(updated), label);
    assert.match(advice.toString(), /this package's docks-kit launcher first on PATH/, label);
    assert.ok(advice.includes("docks-kit sync"), label);
  }
  assert.equal(readFileSync(events, "utf8"), `${expected.join("\n")}\n`, label);
  if (beforeRewrite) {
    const after = statSync(bun);
    assert.equal(after.ino, beforeRewrite.ino, label);
    assert.equal(after.size, beforeRewrite.size, label);
    assert.notEqual(after.mtimeMs, beforeRewrite.mtimeMs, label);
  }
  if (status !== 1) return;
  const message = stderr.toString();
  if (mode === "directory-entry") {
    assert.ok(message.includes(entry), label);
    assert.ok(message.includes("Restore the file"), label);
    return;
  }
  assert.match(message, /\bBun\b/, label);
  if (mode === "unlaunchable-bun") {
    assert.ok(message.includes(bun), label);
    return;
  }
  assert.match(message, /\bPATH\b/, label);
  if (mode === "selected-entry") {
    assert.ok(message.includes(entry), label);
  } else if (retained || mode === "changed-bin") {
    assert.ok(message.includes(join(kit, original)), label);
  } else if (mode === "retargeted-bun") {
    assert.ok(message.includes("docks-kit"), label);
    assert.doesNotMatch(message, /Bun not found/, label);
  } else {
    assert.match(message, /\bchanged\b/, label);
  }
}

async function compare(root: string, controller: VerifierController): Promise<void> {
  const cwd = join(root, "unrelated");
  const home = join(root, "home");
  const kit = join(root, "kit");
  const native = join(root, "docks-kit");
  const bun = process.execPath;
  for (const dir of [cwd, home, kit]) mkdirSync(dir);
  copyFileSync(join(REPO, "package.json"), join(kit, "package.json"));
  symlinkSync(bun, join(root, "bun"));
  const env = { HOME: home, DOCKS_KIT_HOME: kit, PATH: `${root}:/usr/bin:/bin`, TMPDIR: root };
  const context = { cwd, env };

  for (const args of [
    [...RUN_FLAGS, join(REPO, "cli/scripts/build-bundle.ts")],
    ["compile", "--no-script", BUNDLE, "--outfile", native],
  ]) {
    controller.throwIfAborted();
    const { stderr } = await runAsync(
      bun,
      args,
      0,
      context,
      180_000,
      DEFAULT_MAX_BUFFER,
      controller,
    );
    if (stderr.length > 0) process.stderr.write(stderr);
  }

  controller.throwIfAborted();
  const installed = join(kit, packageBin["docks-kit"]);
  mkdirSync(join(kit, "cli/dist"), { recursive: true, mode: 0o700 });
  copyFileSync(join(REPO, packageBin["docks-kit"]), installed);
  copyFileSync(BUNDLE, join(kit, "cli/dist/docks-kit.js"));
  const traced = await runAsync(
    bun,
    [...RUN_FLAGS, installed, "--version"],
    0,
    {
      cwd,
      env: { ...env, DOCKS_KIT_NATIVE: "trace" },
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  assert.equal(traced.stderr.toString(), "docks-kit: compiled\n");
  const candidates: readonly [Candidate, ...Candidate[]] = [
    ["source", bun, [...RUN_FLAGS, SOURCE]],
    ["bundle", bun, [...RUN_FLAGS, BUNDLE]],
    ["native", native, []],
    ["installed", bun, [...RUN_FLAGS, installed]],
  ];
  await runPool(
    CASES,
    (parityCase) =>
      compareCase(parityCase, candidates, ([, command, prefix], args, status) =>
        runAsync(
          command,
          [...prefix, ...args],
          status,
          context,
          15_000,
          DEFAULT_MAX_BUFFER,
          controller,
        ),
      ),
    controller,
  );
  const checkoutTasks: Array<readonly [Candidate, (typeof CHECKOUTS)[number]]> = [];
  for (const candidate of candidates) {
    for (const scenario of CHECKOUTS) {
      if (
        candidate[0] !== "native" &&
        (scenario[1] === "missing-bun" ||
          scenario[1] === "entry-alias" ||
          scenario[1] === "pulled-alias" ||
          scenario[1] === "unlaunchable-bun")
      ) {
        continue;
      }
      checkoutTasks.push([candidate, scenario]);
    }
  }
  await runPool(
    checkoutTasks,
    ([candidate, scenario]) => checkCheckout(root, candidate, scenario, controller),
    controller,
  );
  await runPool(
    PACKAGE_UPDATES,
    (scenario) => checkPackageUpdate(root, native, scenario, controller),
    controller,
  );
  await runPool(
    CURRENT_PACKAGES,
    (scenario) => checkCurrentPackage(root, native, scenario, controller),
    controller,
  );
}

export async function runParityMain(
  work: (root: string, controller: VerifierController) => Promise<void> = compare,
  options: {
    readonly tmpRoot?: string;
    readonly controller?: VerifierController;
  } = {},
): Promise<number> {
  const tmp = realpathSync(options.tmpRoot ?? tmpdir());
  if (tmp.includes(":")) {
    throw new Error('Set TMPDIR to a folder without the PATH delimiter ":"');
  }
  if (tmp.endsWith("/.bun") || tmp.includes("/.bun/")) {
    throw new Error("Set TMPDIR outside .bun so the updater recognizes the npm fixtures");
  }
  if (tmp === REPO || tmp.startsWith(`${REPO}/`)) {
    throw new Error("Set TMPDIR to a folder outside the checkout");
  }
  const root = mkdtempSync(join(tmp, "docks-kit-bun-parity-"));
  const controller = options.controller ?? new VerifierController();
  const removeSignals = controller.installSignalHandlers();
  let failed: unknown;
  let hasFailed = false;
  try {
    await work(root, controller);
  } catch (error) {
    if (!(error instanceof VerifierStopped) && !controller.aborted) {
      failed = error;
      hasFailed = true;
    }
  } finally {
    await controller.shutdown();
    rmSync(root, { recursive: true, force: true });
    removeSignals();
  }
  if (controller.exitCode !== undefined) {
    return controller.exitCode;
  }
  if (hasFailed) throw failed;
  return 0;
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    const usage = "Usage (macOS or Linux): bun .agents/skills/verify/scripts/bun-parity.ts";
    if (process.argv.length === 3 && process.argv[2] === "--help") {
      console.log(usage);
      process.exit(0);
    }
    console.error(usage);
    process.exit(2);
  }

  const code = await runParityMain();
  if (code !== 0) process.exit(code);
  console.log(
    `bun-parity: source, bundle, native and installed match (${CASES.length} cases + checkout updates). Native package updates: ${PACKAGE_UPDATES.length + CURRENT_PACKAGES.length} passed.`,
  );
}
