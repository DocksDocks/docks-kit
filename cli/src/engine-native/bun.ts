import { mkdtemp, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Schema } from "effect";

import { failureText } from "./errorText";
import {
  HostProcess,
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

export class BunInstallFolderFailed extends Schema.TaggedError<
  BunInstallFolderFailed,
  { readonly brand: unique symbol }
>()("BunInstallFolderFailed", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export type BunBootstrapFailure = LoggerWriteFailed | ProcessStopFailed | BunInstallFolderFailed;

const INSTALL_FOLDER_PREFIX = "docks-kit-bun-";

const installFolderFailed = (path: string, cause: unknown): BunInstallFolderFailed =>
  new BunInstallFolderFailed({ path, message: failureText(cause), cause });

export function bunRoot(home: string, env: NodeJS.ProcessEnv): string {
  const configured = env["BUN_INSTALL"];
  return configured !== undefined && configured !== "" ? configured : join(home, ".bun");
}

function predictedExecutable(ctx: Ctx, host: HostOs = hostOs()): string {
  return join(bunRoot(ctx.home, process.env), "bin", host.bunExecutableName);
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

export const bunBootstrap = (
  ctx: Ctx,
  services: EngineServices,
): Effect.Effect<BunRuntimeState, BunBootstrapFailure, HostProcess> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const shared = ctx.bunRuntime;
      if (shared !== undefined) return restore(Deferred.await(shared));

      const outcome = Deferred.makeUnsafe<BunRuntimeState, BunBootstrapFailure>();
      ctx.bunRuntime = outcome;
      return Effect.exit(restore(runBunBootstrap(ctx, services))).pipe(
        Effect.flatMap((exit) => Effect.andThen(Deferred.done(outcome, exit), exit)),
      );
    }),
  );

const withInstallFolder = <A, E, R>(use: (folder: string) => Effect.Effect<A, E, R>) => {
  const folderPrefix = join(tmpdir(), INSTALL_FOLDER_PREFIX);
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
