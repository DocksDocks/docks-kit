import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { isObject, isObjectOrArray } from "effect/Predicate";
import {
  DEFAULT_CLOSE_CONFIRM_MS,
  DEFAULT_MAX_BUFFER,
  formatErrorMessage,
  InternalStopError,
  isCollateralStopError,
  raceWithDeadline,
  runAsync as runVerifierAsync,
  VerifierController,
  VerifierStopped,
} from "./verifyRunner.ts";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_V1 = "https://slsa.dev/provenance/v1";
const CHILD_TIMEOUT_MS = 300_000;
const FETCH_TIMEOUT_MS = 60_000;
const VERIFY_CONCURRENCY = 6;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function isGenericAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || ("code" in error && error.code === "ABORT_ERR");
}

function isControllerAbortError(
  error: unknown,
  controller: VerifierController,
  signal: AbortSignal,
): boolean {
  if (controller.signal.aborted && error === controller.signal.reason) return true;
  if (controller.reason !== undefined && error === controller.reason) return true;
  if (error instanceof VerifierStopped || error instanceof InternalStopError) return true;
  if (
    controller.signal.aborted &&
    signal.aborted &&
    signal.reason === controller.signal.reason &&
    (error === signal.reason || isGenericAbortError(error))
  ) {
    return true;
  }
  return false;
}

function isTimeoutAbortError(
  error: unknown,
  timeoutSignal: AbortSignal,
  signal: AbortSignal,
): boolean {
  if (!timeoutSignal.aborted) return false;
  if (error === timeoutSignal.reason) return true;
  if (error instanceof Error && error.name === "TimeoutError") return true;
  if (
    signal.aborted &&
    signal.reason === timeoutSignal.reason &&
    (error === signal.reason || isGenericAbortError(error))
  ) {
    return true;
  }
  return false;
}

async function cancelBodyBounded(
  response: Response,
  budgetMs: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  const body = response.body;
  if (body === null || body === undefined) return;
  if (abortSignal?.aborted) {
    await raceWithDeadline(
      () => body.cancel().catch(() => {}),
      Math.min(Math.max(0, budgetMs), DEFAULT_CLOSE_CONFIRM_MS),
    );
    return;
  }
  if (abortSignal === undefined) {
    await raceWithDeadline(() => body.cancel().catch(() => {}), budgetMs);
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await raceWithDeadline(() => {
      const cancelling = Promise.resolve()
        .then(() => body.cancel())
        .catch(() => {});
      return new Promise<void>((done) => {
        onAbort = () => done();
        abortSignal.addEventListener("abort", onAbort, { once: true });
        void cancelling.finally(() => done());
      });
    }, budgetMs);
  } finally {
    if (onAbort !== undefined) {
      abortSignal.removeEventListener("abort", onAbort);
    }
  }
}

export async function fetchAttestationJson(
  url: string,
  timeoutMs: number,
  controller: VerifierController,
  fetchImpl: FetchLike = fetch,
): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
  controller.throwIfInterrupted();
  if (controller.aborted) {
    throw new InternalStopError(controller.reason ?? "verifier aborted");
  }
  const deadline = performance.now() + Math.max(0, timeoutMs);
  const remainingMs = (): number => Math.max(0, deadline - performance.now());
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeoutSignal]);
  try {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) {
      await cancelBodyBounded(
        response,
        controller.aborted ? Math.min(remainingMs(), controller.closeConfirmMs) : remainingMs(),
        controller.signal,
      );
      return { ok: false, status: response.status, body: undefined };
    }
    if (controller.aborted) {
      await cancelBodyBounded(response, Math.min(remainingMs(), controller.closeConfirmMs));
      controller.throwIfInterrupted();
      throw new InternalStopError(controller.reason ?? "verifier aborted");
    }
    return { ok: true, status: response.status, body: await response.json() };
  } catch (error) {
    if (controller.interrupted && isControllerAbortError(error, controller, signal)) {
      throw controller.reason ?? new VerifierStopped("SIGTERM", 143);
    }
    if (controller.aborted && isControllerAbortError(error, controller, signal)) {
      throw new InternalStopError(controller.reason ?? "verifier aborted");
    }
    if (isTimeoutAbortError(error, timeoutSignal, signal)) {
      throw new Error(`${url} did not answer within ${timeoutMs / 1000} s`, { cause: error });
    }
    throw error;
  }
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
  return runVerifierAsync({
    command,
    args,
    cwd,
    env,
    timeoutMs,
    maxBuffer,
    controller,
    formatTimeoutError: (call, ms) => new Error(`${call} did not end within ${ms / 1000} s`),
    onClose: ({ status, signal, stdout, stderr }, call) =>
      signal === null && status === 0
        ? { ok: true, value: stdout.toString("utf8") }
        : {
            ok: false,
            error: new Error(
              `${call} ${signal ? `signal ${signal}` : `exited ${status}`}: ${stderr.toString("utf8").trim()}`,
            ),
          },
  });
}

function resolvePackedTarball(tgzDir: string, filename: unknown): string {
  if (filename === undefined || filename === null) {
    throw new TypeError("npm pack returned no filename");
  }
  if (typeof filename !== "string") {
    throw new TypeError("npm pack returned a non-string filename");
  }
  if (filename.length === 0) {
    throw new Error("npm pack returned an empty filename");
  }
  if (
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    isAbsolute(filename) ||
    /^[a-zA-Z]:/.test(filename)
  ) {
    throw new Error(`npm pack returned an unsafe filename: ${JSON.stringify(filename)}`);
  }
  const resolvedDir = resolve(tgzDir);
  const file = resolve(resolvedDir, filename);
  if (dirname(file) !== resolvedDir || basename(file) !== filename) {
    throw new Error(`npm pack returned an unsafe filename: ${JSON.stringify(filename)}`);
  }
  return file;
}

function lockEntries(text: string): ReadonlyMap<string, LockEntry> {
  const lock: unknown = typeof Bun === "undefined" ? JSON.parse(text) : Bun.JSONC.parse(text);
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
  if (manifestSettled.status === "rejected") {
    if (
      isCollateralStopError(manifestSettled.reason) &&
      lockSettled.status === "rejected" &&
      !isCollateralStopError(lockSettled.reason)
    ) {
      throw lockSettled.reason;
    }
    throw manifestSettled.reason;
  }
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
    readonly fetch?: FetchLike;
    readonly run?: (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
      env?: Record<string, string> | "inherit",
    ) => Promise<string>;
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
  const fetchImpl = options.fetch ?? fetch;

  let exitCode = 0;
  let removeSignals: (() => void) | undefined;
  try {
    removeSignals = controller.installSignalHandlers();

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
      options.run !== undefined
        ? options.run(command, args, cwd, env)
        : runAsync(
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

    function inspectAttestationResponse(response: {
      readonly ok: boolean;
      readonly status: number;
      readonly body: unknown;
    }): { readonly problem?: string; readonly bundle?: unknown } {
      if (!response.ok) return { problem: `attestations HTTP ${response.status}` };
      if (response.body === null || response.body === undefined)
        throw new TypeError("the npm registry returned no attestations response body");
      const attestations = isObject(response.body) ? response.body["attestations"] : undefined;
      if (attestations === undefined || attestations === null)
        return { problem: "no SLSA v1 provenance" };
      if (!Array.isArray(attestations))
        throw new TypeError("the npm registry returned a non-array attestations field");
      const slsa: unknown = attestations.find((item: unknown) => {
        if (item === null) throw new TypeError("the npm registry returned a null attestation");
        return isObject(item) && item["predicateType"] === SLSA_V1;
      });
      if (!isObject(slsa) || slsa["bundle"] === undefined)
        return { problem: "no SLSA v1 provenance" };
      return { bundle: slsa["bundle"] };
    }

    async function verify(entry: LockEntry): Promise<string | undefined> {
      controller.throwIfInterrupted();
      if (controller.aborted) {
        throw new InternalStopError(controller.reason ?? "verifier aborted");
      }
      if (!entry.name.startsWith(scope)) return `outside ${scope}`;
      if (entry.version !== version) return `version ${entry.version}, not ${version}`;
      const spec = `${entry.name}@${entry.version}`;
      const [packSettled, attestSettled] = await Promise.allSettled([
        run("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", tgz], out),
        fetchAttestationJson(
          `https://registry.npmjs.org/-/npm/v1/attestations/${spec}`,
          FETCH_TIMEOUT_MS,
          controller,
          fetchImpl,
        ),
      ]);
      if (packSettled.status === "rejected") {
        if (!isCollateralStopError(packSettled.reason)) throw packSettled.reason;
        if (attestSettled.status === "rejected") {
          if (!isCollateralStopError(attestSettled.reason)) throw attestSettled.reason;
          throw packSettled.reason;
        }
        const inspected = inspectAttestationResponse(attestSettled.value);
        if (inspected.problem !== undefined) return inspected.problem;
        throw packSettled.reason;
      }
      const packed: unknown = JSON.parse(packSettled.value);
      if (packed === null) throw new TypeError("npm pack returned null");
      const first = isObjectOrArray(packed) ? packed[0] : undefined;
      const filename = isObject(first) ? first["filename"] : undefined;
      const file = resolvePackedTarball(tgz, filename);
      const bytes = readFileSync(file);
      const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
      if (integrity !== entry.integrity) return `tarball ${integrity}, lock ${entry.integrity}`;
      if (attestSettled.status === "rejected") throw attestSettled.reason;
      const inspected = inspectAttestationResponse(attestSettled.value);
      if (inspected.problem !== undefined) return inspected.problem;
      controller.throwIfInterrupted();
      if (controller.aborted) {
        throw new InternalStopError(controller.reason ?? "verifier aborted");
      }
      const bundle = `${file}.sigstore.json`;
      writeFileSync(bundle, JSON.stringify(inspected.bundle));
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
          if (subject === null)
            throw new TypeError("gh attestation verify returned a null subject");
          return isObject(subject) ? subject["name"] : undefined;
        });
        return `verified subjects ${JSON.stringify(names)}, not ${purl} with the tarball SHA-512`;
      }
      return undefined;
    }

    try {
      let changed: Array<LockEntry> | undefined;
      try {
        changed = await changedEntries();
      } catch (error) {
        if (controller.exitCode !== undefined || error instanceof VerifierStopped) {
          if (!isCollateralStopError(error)) {
            console.log(`FAIL lock: ${formatErrorMessage(error)}`);
          }
          exitCode =
            controller.exitCode ?? (error instanceof VerifierStopped ? error.exitCode : 130);
        } else {
          console.log(`FAIL lock: ${formatErrorMessage(error)}`);
          exitCode = 1;
        }
      }

      if (changed !== undefined && !controller.aborted) {
        type EntryOutcome =
          | { readonly status: "unattempted" }
          | { readonly status: "ok" }
          | { readonly status: "failed"; readonly message: string }
          | { readonly status: "incomplete"; readonly reason: string };
        const outcomes: Array<EntryOutcome> = Array.from({ length: changed.length }, () => ({
          status: "unattempted",
        }));
        let nextEntry = 0;
        await Promise.all(
          Array.from({ length: Math.min(VERIFY_CONCURRENCY, changed.length) }, async () => {
            while (nextEntry < changed.length) {
              if (controller.aborted) break;
              const index = nextEntry++;
              try {
                const problem = await verify(changed[index]);
                outcomes[index] =
                  problem === undefined ? { status: "ok" } : { status: "failed", message: problem };
              } catch (error) {
                if (isCollateralStopError(error)) {
                  outcomes[index] = {
                    status: "incomplete",
                    reason: formatErrorMessage(error),
                  };
                  if (controller.interrupted || error instanceof VerifierStopped) break;
                  continue;
                }
                outcomes[index] = {
                  status: "failed",
                  message: formatErrorMessage(error),
                };
                if (controller.interrupted) break;
              }
            }
          }),
        );

        let failed = 0;
        let verifiedCount = 0;
        let incomplete = 0;
        let unattempted = 0;
        for (let index = 0; index < changed.length; index += 1) {
          const entry = changed[index];
          const outcome = outcomes[index];
          if (outcome.status === "ok") {
            verifiedCount += 1;
            console.log(`ok entry ${entry.name}@${entry.version}`);
          } else if (outcome.status === "failed") {
            failed += 1;
            console.log(`FAIL entry ${entry.name}@${entry.version}: ${outcome.message}`);
          } else if (outcome.status === "incomplete") {
            incomplete += 1;
            console.log(
              `incomplete entry ${entry.name}@${entry.version}: stopped before completion`,
            );
          } else {
            unattempted += 1;
          }
        }
        if (controller.aborted) {
          const detail =
            controller.reason instanceof Error
              ? controller.reason.message
              : typeof controller.reason === "string"
                ? controller.reason
                : "aborted";
          const summaryParts: Array<string> = [];
          if (verifiedCount > 0) summaryParts.push(`${verifiedCount} ok`);
          if (failed > 0) summaryParts.push(`${failed} failed`);
          if (incomplete > 0) summaryParts.push(`${incomplete} incomplete`);
          if (unattempted > 0) summaryParts.push(`${unattempted} unattempted`);
          const counts = summaryParts.length > 0 ? `; ${summaryParts.join(", ")}` : "";
          console.log(`sdk lock: aborted (${detail}${counts})`);
          exitCode = 1;
        } else if (failed > 0 || verifiedCount === 0) {
          console.log(`sdk lock: ${failed} of ${changed.length} changed entries failed`);
          exitCode = 1;
        } else {
          console.log(`sdk lock: ${changed.length} changed entries verified`);
        }
      }
    } finally {
      const shutdown = await controller.shutdown();
      if (!shutdown.confirmed) {
        console.error(
          `sdk-lock-verify: child termination could not be confirmed (${shutdown.unconfirmed.join("; ")})`,
        );
        if (exitCode === 0) exitCode = 1;
      }
    }
  } finally {
    removeSignals?.();
  }
  return controller.exitCode ?? exitCode;
}

if (import.meta.main) {
  const code = await runSdkLockMain();
  if (code !== 0) process.exit(code);
}
