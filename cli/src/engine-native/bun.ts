/**
 * The one managed install: Bun. `bunBootstrap` resolves an existing Bun or
 * runs the pinned installer once per engine run. The installer runs through
 * the process service (`exec.ts HostProcess`), so an interrupt stops it.
 */
import { mkdtemp, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Deferred, Effect, Schema } from "effect";

import { failureText } from "./errorText";
import {
  HostProcess,
  p,
  refusalAsResult,
  type ProcessOptions,
  type ProcessResult,
  type ProcessStopFailed,
} from "./exec";
import type { Ctx } from "./index";
import type { LoggerWriteFailed } from "./logger";
import type { EngineServices } from "./services";
import { hostOs, type HostOs } from "./os";
import { field } from "./toolchain";

export type BunRuntimeState =
  | { readonly kind: "ready"; readonly executable: string }
  | {
      readonly kind: "deferred";
      readonly reason: "missing-curl" | "download-failed" | "installer-failed" | "install-failed";
    };

const ready = (executable: string): BunRuntimeState => ({ kind: "ready", executable });

const deferred = (
  reason: Extract<BunRuntimeState, { readonly kind: "deferred" }>["reason"],
): BunRuntimeState => ({ kind: "deferred", reason });

/**
 * The bootstrap could not make or remove its temporary installer folder;
 * `message` is the message of the file system error, which `cause` keeps.
 */
export class BunInstallFolderFailed extends Schema.TaggedError<
  BunInstallFolderFailed,
  { readonly brand: unique symbol }
>()("BunInstallFolderFailed", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * A failed bootstrap: a logger write failed, the stop of an interrupted child
 * failed, or the installer folder failed.
 */
export type BunBootstrapFailure = LoggerWriteFailed | ProcessStopFailed | BunInstallFolderFailed;

const INSTALL_FOLDER_PREFIX = "docks-kit-bun-";

/** The installer folder at `path` failed; `cause` is the Node error. */
const installFolderFailed = (path: string, cause: unknown): BunInstallFolderFailed =>
  new BunInstallFolderFailed({ path, message: failureText(cause), cause });

function predictedExecutable(ctx: Ctx, host: HostOs = hostOs()): string {
  const root =
    process.env["BUN_INSTALL"] !== undefined && process.env["BUN_INSTALL"] !== ""
      ? process.env["BUN_INSTALL"]!
      : p(ctx.home, ".bun");
  return p(root, "bin", host.bunExecutableName);
}

type BunInstallResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "download-failed" | "installer-failed";
      readonly detail: string;
    };

function processFailure(result: ProcessResult): string {
  const details = [result.error?.message, result.stderr.trim()].filter(
    (value): value is string => value !== undefined && value !== "",
  );
  return (
    details.join(": ") ||
    (result.exitCode === null
      ? "the process ended without an exit code"
      : `exit code ${result.exitCode}`)
  );
}

const installBun = (
  pin: string,
  directory: string,
  host: HostOs,
): Effect.Effect<BunInstallResult, ProcessStopFailed, HostProcess> =>
  Effect.gen(function* () {
    const hostProcess = yield* HostProcess;
    const options: ProcessOptions = { stdio: ["ignore", "ignore", "pipe"] };
    const installer = host.bunInstaller(pin, directory);
    const download = yield* refusalAsResult(
      hostProcess.run(installer.download.command, installer.download.args, options),
    );
    if (download.error !== undefined || download.exitCode !== 0) {
      const failed: BunInstallResult = {
        ok: false,
        reason: "download-failed",
        detail: processFailure(download),
      };
      return failed;
    }
    const install = yield* refusalAsResult(
      hostProcess.run(installer.run.command, installer.run.args, options),
    );
    if (install.error !== undefined || install.exitCode !== 0) {
      const failed: BunInstallResult = {
        ok: false,
        reason: "installer-failed",
        detail: processFailure(install),
      };
      return failed;
    }
    const installed: BunInstallResult = { ok: true };
    return installed;
  });

/**
 * The Bun runtime of this engine run. The first call runs the bootstrap and
 * keeps its outcome in the run context (`Ctx.bunRuntime`); every later or
 * concurrent call of the same run waits for that outcome, so one run installs
 * Bun at most once. Only the claim and the shared outcome are protected: the
 * bootstrap itself runs interruptibly, so an interrupt stops a waiting probe
 * or installer, and its exit, an interruption included, completes the outcome
 * for every waiter. A waiter waits interruptibly.
 */
export const bunBootstrap = (
  ctx: Ctx,
  services: EngineServices,
): Effect.Effect<BunRuntimeState, BunBootstrapFailure, HostProcess> =>
  // The check, the claim, and the completion run in the mask, so no interrupt
  // comes between the claim and the start of the bootstrap.
  Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const shared = ctx.bunRuntime;
      if (shared !== undefined) return restore(Deferred.await(shared));
      // The check and the claim run in one synchronous step, so a second caller sees the claim.
      const outcome = Deferred.makeUnsafe<BunRuntimeState, BunBootstrapFailure>();
      ctx.bunRuntime = outcome;
      return Effect.exit(restore(runBunBootstrap(ctx, services))).pipe(
        Effect.flatMap((exit) => Effect.andThen(Deferred.done(outcome, exit), exit)),
      );
    }),
  );

/**
 * The temporary installer folder for `use`. The folder is made before `use`
 * and removed after it, also after an interrupt. A failed removal fails the
 * bootstrap with `BunInstallFolderFailed` and replaces the installer outcome,
 * as the former `finally` block did.
 */
const withInstallFolder = <A, E, R>(use: (folder: string) => Effect.Effect<A, E, R>) => {
  // The prefix goes to the OS as written, as `mkdtempSync` got it before: the OS
  // resolves a symlink in TMPDIR before a following `..`, and a path join would not.
  const folderPrefix = p(tmpdir(), INSTALL_FOLDER_PREFIX);
  return Effect.acquireUseRelease(
    Effect.callback<string, BunInstallFolderFailed>((resume) => {
      mkdtemp(folderPrefix, (error, folder) =>
        resume(
          error === null
            ? Effect.succeed(folder)
            : Effect.fail(installFolderFailed(folderPrefix, error)),
        ),
      );
    }),
    use,
    // `rmSync` keeps the Node error: the `FileSystem.remove` adapter of Bun 1.4.5 reports `EPERM` as `EFAULT`.
    (folder) =>
      Effect.try({
        try: () => rmSync(folder, { recursive: true, force: true }),
        catch: (cause) => installFolderFailed(folder, cause),
      }),
  );
};

const runBunBootstrap = (
  ctx: Ctx,
  services: EngineServices,
): Effect.Effect<BunRuntimeState, BunBootstrapFailure, HostProcess> =>
  Effect.gen(function* () {
    const host = hostOs(services.platform.name());
    const { logger } = services;

    const existing = yield* services.deps.path("bun");
    if (existing !== "") return ready(existing);

    const pin = field("bun", "verified");
    if (pin === "") {
      yield* logger.warn("Bun bootstrap aborted — SoT/toolchain.json has no verified Bun pin");
      return deferred("install-failed");
    }
    if ((yield* services.deps.probe("curl")).state === "missing") {
      yield* services.deps.warnMissing(
        "curl",
        logger,
        "cannot bootstrap Bun; install Bun manually, then re-run sync",
      );
      return deferred("missing-curl");
    }
    if (ctx.dryRun) {
      const executable = predictedExecutable(ctx, host);
      yield* logger.echo(`[dry-run] install Bun ${pin} (kit-verified) -> ${executable}`);
      return ready(executable);
    }
    yield* logger.warn(`Bun not found — installing Bun ${pin} (kit-verified)...`);
    const result = yield* withInstallFolder((folder) => installBun(pin, folder, host));
    if (!result.ok) {
      const stage = result.reason === "download-failed" ? "installer download" : "installer";
      yield* logger.warn(
        `Bun ${stage} failed (${result.detail}). Install Bun manually from https://bun.sh/docs/installation, then re-run sync.`,
      );
      return deferred(result.reason);
    }

    const executable = yield* services.deps.path("bun");
    if (executable === "") {
      yield* logger.warn(
        "Bun install failed. Install manually from https://bun.sh/docs/installation, then re-run sync.",
      );
      return deferred("install-failed");
    }
    const version = yield* services.deps.version("bun");
    yield* logger.change(`Bun installed (${version !== "" ? version : "version unknown"})`);
    return ready(executable);
  });
