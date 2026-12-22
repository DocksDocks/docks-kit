import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isObject, isObjectOrArray } from "effect/Predicate";
import { fetchJson } from "./deadlines.ts";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_V1 = "https://slsa.dev/provenance/v1";
const CHILD_TIMEOUT_MS = 300_000;
const FETCH_TIMEOUT_MS = 60_000;
const VERIFY_CONCURRENCY = 6;
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_TERM_GRACE_MS = 200;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
const POLL_INTERVAL_MS = 15;

type VerifierSignal = "SIGINT" | "SIGTERM";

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

  get signal(): AbortSignal {
    return this.abortController.signal;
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

function raceSignal<T>(promise: Promise<T>, controller: VerifierController): Promise<T> {
  if (controller.aborted) {
    return Promise.reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
  }
  const { promise: out, resolve: finish, reject } = Promise.withResolvers<T>();
  const onAbort = (): void => {
    reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
  };
  controller.signal.addEventListener("abort", onAbort, { once: true });
  promise.then(
    (value) => {
      controller.signal.removeEventListener("abort", onAbort);
      finish(value);
    },
    (error) => {
      controller.signal.removeEventListener("abort", onAbort);
      reject(error);
    },
  );
  return out;
}

interface LockEntry {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
}

export function runAsync(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = CHILD_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  controller?: VerifierController,
): Promise<string> {
  if (controller?.aborted) {
    return Promise.reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
  }
  const { promise, resolve: done, reject } = Promise.withResolvers<string>();
  const child = spawn(command, [...args], {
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
  const call = `${command} ${args.join(" ")}`;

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
    void triggerStop(new Error(`${call} did not end within ${timeoutMs / 1000} s`));
  }, timeoutMs);

  const unregister = controller?.register({
    pid: child.pid,
    settled: settledGate.promise,
    stop: () => triggerStop(controller.reason ?? new VerifierStopped("SIGTERM", 143)),
  });

  const failOverflow = (): void => {
    if (settled || terminating) return;
    void triggerStop(Object.assign(new Error(`spawn ${command} ENOBUFS`), { code: "ENOBUFS" }));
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
    finishReject(error);
  });
  child.on("close", (status) => {
    exited = true;
    closed = true;
    exitGate.resolve();
    closeGate.resolve();
    if (settled || terminating) return;
    settled = true;
    clearTimeout(timer);
    unregister?.();
    settledGate.resolve();
    const stdout = Buffer.concat(stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(stderrChunks).toString("utf8");
    if (status !== 0) {
      reject(new Error(`${call} exited ${status}: ${stderr.trim()}`));
      return;
    }
    done(stdout);
  });
  return promise;
}

function lockEntries(text: string): ReadonlyMap<string, LockEntry> {
  const lock: unknown = Bun.JSONC.parse(text);
  const packages = isObject(lock) ? lock["packages"] : undefined;
  const entries = new Map<string, LockEntry>();
  if (!isObjectOrArray(packages)) return entries;
  for (const [key, value] of Object.entries(packages)) {
    if (!Array.isArray(value)) continue;
    const [ident, , , integrity]: readonly unknown[] = value;
    if (typeof ident !== "string") continue;
    const at = ident.lastIndexOf("@");
    entries.set(key, {
      key,
      name: ident.slice(0, at),
      version: ident.slice(at + 1),
      integrity: typeof integrity === "string" ? integrity : "",
    });
  }
  return entries;
}

export async function loadBaseSdkFiles(
  readManifest: () => Promise<string>,
  readLock: () => Promise<string>,
  targetScope: string,
  targetVersion: string,
): Promise<{ readonly manifest: unknown; readonly lock: string }> {
  const [manifestSettled, lockSettled] = await Promise.allSettled([readManifest(), readLock()]);
  if (manifestSettled.status === "rejected") throw manifestSettled.reason;
  const baseManifest: unknown = JSON.parse(manifestSettled.value);
  if (baseManifest === null) throw new TypeError("the base cli/sdk-check/package.json is null");
  if (isObject(baseManifest)) {
    for (const section of ["dependencies", "devDependencies"]) {
      const deps = baseManifest[section];
      if (!isObjectOrArray(deps)) continue;
      for (const name of Object.keys(deps)) {
        if (name.startsWith(targetScope)) Reflect.set(deps, name, targetVersion);
      }
    }
  }
  if (lockSettled.status === "rejected") throw lockSettled.reason;
  return { manifest: baseManifest, lock: lockSettled.value };
}

export async function runSdkLockMain(
  argv: ReadonlyArray<string> = process.argv.slice(2),
  options: {
    readonly controller?: VerifierController;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      base: { type: "string" },
      version: { type: "string" },
      scope: { type: "string" },
      repo: { type: "string" },
      workflow: { type: "string" },
      "source-ref": { type: "string" },
      commit: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
  });

  function required(name: keyof typeof values): string | undefined {
    const value = values[name];
    if (typeof value !== "string" || value === "") {
      console.error(`sdk-lock-verify: --${name} is required`);
      return undefined;
    }
    return value;
  }

  const baseArg = required("base");
  const versionArg = baseArg === undefined ? undefined : required("version");
  const scopeArg = versionArg === undefined ? undefined : required("scope");
  const repoArg = scopeArg === undefined ? undefined : required("repo");
  const workflowArg = repoArg === undefined ? undefined : required("workflow");
  const sourceRefArg = workflowArg === undefined ? undefined : required("source-ref");
  const commitArg = sourceRefArg === undefined ? undefined : required("commit");
  const outArg = commitArg === undefined ? undefined : required("out");
  if (
    baseArg === undefined ||
    versionArg === undefined ||
    scopeArg === undefined ||
    repoArg === undefined ||
    workflowArg === undefined ||
    sourceRefArg === undefined ||
    commitArg === undefined ||
    outArg === undefined
  ) {
    return 2;
  }

  const base: string = baseArg;
  const version: string = versionArg;
  const scope: string = scopeArg;
  const repo: string = repoArg;
  const workflow: string = workflowArg;
  const sourceRef: string = sourceRefArg;
  const commit: string = commitArg;
  const out = resolve(outArg);
  const checkout = options.cwd ?? process.cwd();
  const baseEnv = options.env ?? process.env;
  const controller = options.controller ?? new VerifierController();
  const removeSignals = controller.installSignalHandlers();

  const sdk = join(out, "sdk");
  const tgz = join(out, "tgz");
  const cache = join(out, "cache");
  const npmrc = join(out, "npmrc");
  for (const dir of [sdk, tgz, cache]) mkdirSync(dir, { recursive: true });
  writeFileSync(npmrc, "");
  const childEnv: Record<string, string> = {
    PATH: baseEnv["PATH"] ?? "",
    BUN_INSTALL_CACHE_DIR: cache,
    npm_config_cache: join(cache, "npm"),
    npm_config_userconfig: npmrc,
  };

  const run = (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
    env: Record<string, string> | "inherit" = childEnv,
  ): Promise<string> =>
    runAsync(
      command,
      args,
      cwd,
      env === "inherit" ? baseEnv : env,
      CHILD_TIMEOUT_MS,
      DEFAULT_MAX_BUFFER,
      controller,
    );

  async function changedEntries(): Promise<Array<LockEntry>> {
    const { manifest: baseManifest, lock: baseLock } = await loadBaseSdkFiles(
      () => run("git", ["show", `${base}:cli/sdk-check/package.json`], checkout, "inherit"),
      () => run("git", ["show", `${base}:cli/sdk-check/bun.lock`], checkout, "inherit"),
      scope,
      version,
    );
    controller.throwIfAborted();
    writeFileSync(join(sdk, "package.json"), `${JSON.stringify(baseManifest, null, 2)}\n`);
    writeFileSync(join(sdk, "bun.lock"), baseLock);
    await run(process.execPath, ["install", "--ignore-scripts", "--lockfile-only"], sdk);

    const before = lockEntries(baseLock);
    return [...lockEntries(readFileSync(join(sdk, "bun.lock"), "utf8")).values()].filter(
      (entry) => {
        const old = before.get(entry.key);
        return (
          old === undefined ||
          old.name !== entry.name ||
          old.version !== entry.version ||
          old.integrity !== entry.integrity
        );
      },
    );
  }

  async function verify(entry: LockEntry): Promise<string | undefined> {
    controller.throwIfAborted();
    if (!entry.name.startsWith(scope)) return `outside ${scope}`;
    if (entry.version !== version) return `version ${entry.version}, not ${version}`;
    const spec = `${entry.name}@${entry.version}`;
    const [packSettled, attestSettled] = await Promise.allSettled([
      run("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", tgz], out),
      raceSignal(
        fetchJson(`https://registry.npmjs.org/-/npm/v1/attestations/${spec}`, FETCH_TIMEOUT_MS),
        controller,
      ),
    ]);
    controller.throwIfAborted();
    if (packSettled.status === "rejected") throw packSettled.reason;
    const packed: unknown = JSON.parse(packSettled.value);
    if (packed === null) throw new TypeError("npm pack returned null");
    const first = isObjectOrArray(packed) ? packed[0] : undefined;
    const filename = isObject(first) ? first["filename"] : undefined;
    if (filename !== undefined && filename !== null && typeof filename !== "string")
      throw new TypeError("npm pack returned a non-string filename");
    const file = join(tgz, filename ?? "");
    const bytes = readFileSync(file);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (integrity !== entry.integrity) return `tarball ${integrity}, lock ${entry.integrity}`;
    if (attestSettled.status === "rejected") throw attestSettled.reason;
    const response = attestSettled.value;
    if (!response.ok) return `attestations HTTP ${response.status}`;
    if (response.body === null || response.body === undefined)
      throw new TypeError("the npm registry returned no attestations response body");
    const attestations = isObject(response.body) ? response.body["attestations"] : undefined;
    if (attestations === undefined || attestations === null) return "no SLSA v1 provenance";
    if (!Array.isArray(attestations))
      throw new TypeError("the npm registry returned a non-array attestations field");
    const slsa: unknown = attestations.find((item: unknown) => {
      if (item === null) throw new TypeError("the npm registry returned a null attestation");
      return isObject(item) && item["predicateType"] === SLSA_V1;
    });
    if (!isObject(slsa) || slsa["bundle"] === undefined) return "no SLSA v1 provenance";
    const bundle = `${file}.sigstore.json`;
    writeFileSync(bundle, JSON.stringify(slsa["bundle"]));
    controller.throwIfAborted();
    const verified: unknown = JSON.parse(
      await run(
        "gh",
        [
          "attestation",
          "verify",
          file,
          "--bundle",
          bundle,
          "--format",
          "json",
          "--hostname",
          "github.com",
          "--digest-alg",
          "sha512",
          "--repo",
          repo,
          "--signer-workflow",
          `${repo}/${workflow}`,
          "--source-ref",
          sourceRef,
          "--source-digest",
          commit,
          "--cert-oidc-issuer",
          OIDC_ISSUER,
          "--deny-self-hosted-runners",
        ],
        out,
        "inherit",
      ),
    );
    if (!Array.isArray(verified)) throw new TypeError("gh attestation verify returned no array");
    const subjects = verified.flatMap((result: unknown): unknown => {
      if (result === null) throw new TypeError("gh attestation verify returned a null result");
      const verification = isObject(result) ? result["verificationResult"] : undefined;
      const statement = isObject(verification) ? verification["statement"] : undefined;
      return isObject(statement) ? (statement["subject"] ?? []) : [];
    });
    const purl = `pkg:npm/${entry.name.replace("@", "%40")}@${entry.version}`;
    const hex = createHash("sha512").update(bytes).digest("hex");
    const [only] = subjects;
    const digest = isObject(only) ? only["digest"] : undefined;
    if (
      subjects.length !== 1 ||
      !isObject(only) ||
      only["name"] !== purl ||
      !isObject(digest) ||
      digest["sha512"] !== hex
    ) {
      const names = subjects.map((subject) => {
        if (subject === null) throw new TypeError("gh attestation verify returned a null subject");
        return isObject(subject) ? subject["name"] : undefined;
      });
      return `verified subjects ${JSON.stringify(names)}, not ${purl} with the tarball SHA-512`;
    }
    return undefined;
  }

  let exitCode = 0;
  try {
    let changed: Array<LockEntry> | undefined;
    try {
      changed = await changedEntries();
    } catch (error) {
      if (controller.aborted || error instanceof VerifierStopped) {
        exitCode = controller.exitCode ?? 130;
      } else {
        console.log(`FAIL lock: ${error instanceof Error ? error.message : String(error)}`);
        exitCode = 1;
      }
    }

    if (changed !== undefined && !controller.aborted) {
      const problems: Array<string | undefined> = Array.from({ length: changed.length });
      let nextEntry = 0;
      await Promise.all(
        Array.from({ length: Math.min(VERIFY_CONCURRENCY, changed.length) }, async () => {
          while (nextEntry < changed.length) {
            if (controller.aborted) break;
            const index = nextEntry++;
            try {
              problems[index] = await verify(changed[index]);
            } catch (error) {
              if (controller.aborted || error instanceof VerifierStopped) break;
              problems[index] = error instanceof Error ? error.message : String(error);
            }
          }
        }),
      );

      if (!controller.aborted) {
        let failed = 0;
        for (let index = 0; index < changed.length; index += 1) {
          const entry = changed[index];
          const problem = problems[index];
          if (problem === undefined) {
            console.log(`ok entry ${entry.name}@${entry.version}`);
          } else {
            failed += 1;
            console.log(`FAIL entry ${entry.name}@${entry.version}: ${problem}`);
          }
        }
        if (failed > 0 || changed.length === 0) {
          console.log(`sdk lock: ${failed} of ${changed.length} changed entries failed`);
          exitCode = 1;
        } else {
          console.log(`sdk lock: ${changed.length} changed entries verified`);
        }
      }
    }
  } finally {
    await controller.shutdown();
    removeSignals();
  }
  return controller.exitCode ?? exitCode;
}

if (import.meta.main) {
  const code = await runSdkLockMain();
  if (code !== 0) process.exit(code);
}
