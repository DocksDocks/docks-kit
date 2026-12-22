import { basename } from "node:path";
import { Effect, FileSystem, Option, Schema, type Result } from "effect";

import { payloadDisplayPath, payloadText } from "../payload";
import { CONFIG_IS_STABLE, CONFIG_PATH, type PayloadPath } from "../payloadSource";
import { replaceFile, replaceFileKeepingOwner } from "./atomicWrite";
import { decodeUtf8KeepingBom, pathExists, pathMissing, readBytesIfExists } from "./fileText";
import type { Ctx } from "./index";
import { prepareConfig, type OmpYamlInvalid } from "./ompYaml";
import { mutationRegion } from "./signalGuard";

export type OmpTextPayloadPath = Extract<PayloadPath, `SoT/.omp/${string}`>;

export class OmpTargetRefused extends Schema.TaggedError<
  OmpTargetRefused,
  { readonly brand: unique symbol }
>()("OmpTargetRefused", {
  message: Schema.String,
}) {}

const refuseUnreplaceable = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const writable = yield* fs.access(target, { writable: true }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "PermissionDenied",
      () => Effect.succeed(false),
    ),
  );
  if (!writable) {
    return yield* new OmpTargetRefused({
      message: `${target} is read-only; sync does not replace it. Make it writable, then run docks-kit sync again`,
    });
  }
  const links = Option.getOrUndefined((yield* fs.stat(target)).nlink);
  if (links !== undefined && links > 1n) {
    return yield* new OmpTargetRefused({
      message: `${target} has more than one hard link; sync does not replace it, because its other names would keep the old text. Remove the other links, then run docks-kit sync again`,
    });
  }
  return undefined;
});

export const ensureDirectory = Effect.fn("ensureDirectory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(directory).pipe(Effect.catchIf(pathMissing, () => Effect.undefined));
  if (info !== undefined && info.type === "Directory") {
    if ((info.mode & 0o777) !== 0o700) {
      yield* mutationRegion(fs.chmod(directory, 0o700));
    }
    return;
  }
  if (info !== undefined && info.type === "SymbolicLink") {
    const target = yield* fs
      .stat(directory)
      .pipe(Effect.catchIf(pathMissing, () => Effect.undefined));
    if (target !== undefined && target.type === "Directory") return;
  }
  yield* mutationRegion(
    Effect.andThen(
      fs.makeDirectory(directory, { recursive: true, mode: 0o700 }),
      fs.chmod(directory, 0o700),
    ),
  );
});

const backupPrivateFile = Effect.fn("backupPrivateFile")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(target);
  yield* replaceFile(`${target}.bak`, bytes, { mode: 0o600 });
});

export const syncWholeFile = Effect.fn("syncWholeFile")(function* (
  ctx: Ctx,
  sourcePath: OmpTextPayloadPath,
  target: string,
  alreadyMessage: string,
  syncedMessage: string,
) {
  const { change, echo, verbose } = ctx.services.logger;
  const fs = yield* FileSystem.FileSystem;
  const source = payloadDisplayPath(sourcePath);
  const content = payloadText(sourcePath);

  if (ctx.dryRun) {
    yield* echo(`[dry-run] cp ${source} -> ${target}`);
    return;
  }

  const existingBytes = (yield* pathExists(target)) ? yield* fs.readFile(target) : undefined;
  if (existingBytes !== undefined && decodeUtf8KeepingBom(existingBytes) === content) {
    yield* verbose(alreadyMessage);
    return;
  }

  const needsBackup = existingBytes !== undefined || (yield* pathExists(target));
  if (needsBackup) yield* refuseUnreplaceable(target);
  yield* mutationRegion(
    Effect.gen(function* () {
      if (needsBackup) yield* backupPrivateFile(target);
      yield* replaceFileKeepingOwner(target, content, { mode: 0o600 }).pipe(
        Effect.catchTag("OwnerNotKept", () =>
          Effect.fail(
            new OmpTargetRefused({
              message: `${target} has an owner or group that sync cannot keep; sync does not replace it. Run docks-kit sync as its owner, or give the file to the sync user, then run docks-kit sync again`,
            }),
          ),
        ),
      );
    }),
  );
  yield* change(syncedMessage);
  ctx.nextStepTriggers.ompRestart = true;
});

function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.byteLength !== right.byteLength) return false;
  return Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(
    Buffer.from(right.buffer, right.byteOffset, right.byteLength),
  );
}

const readYamlBytes = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.stat(target).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );
  return exists
    ? yield* fs.readFile(target).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      )
    : undefined;
});

interface YamlDeployment {
  readonly sourcePath: OmpTextPayloadPath;
  readonly target: string;
  readonly deployed: string | undefined;
  readonly deployedBytes: Uint8Array | undefined;
  readonly text: string;
  readonly mergeChanged: boolean;
  readonly removals?: {
    readonly pruned: ReadonlyArray<string>;
    readonly hadMapping: boolean;
  };
}

export const prepareOmpConfig = Effect.fn("prepareOmpConfig")(function* (target: string) {
  const deployedBytes = yield* readYamlBytes(target);
  const deployed = deployedBytes === undefined ? undefined : decodeUtf8KeepingBom(deployedBytes);
  const shipped = payloadText(CONFIG_PATH);
  const install = deployed === undefined;
  const { text, mergeChanged, ...removals } =
    CONFIG_IS_STABLE && (install || deployed === shipped)
      ? { text: shipped, mergeChanged: install, pruned: [], hadMapping: !install }
      : yield* Effect.fromResult(prepareConfig(shipped, deployed));
  return {
    sourcePath: CONFIG_PATH,
    target,
    deployed,
    deployedBytes,
    text,
    mergeChanged,
    removals,
  } satisfies YamlDeployment;
});

const changedDuringSync = (target: string) =>
  new OmpTargetRefused({
    message: `${target} changed during sync. Check the file, then run docks-kit sync again`,
  });

export const deployYaml = Effect.fn("deployYaml")(function* (ctx: Ctx, plan: YamlDeployment) {
  const { change, echo, verbose } = ctx.services.logger;
  const { sourcePath, target, deployed, deployedBytes, text, mergeChanged, removals } = plan;
  const name = basename(sourcePath);
  const source = payloadDisplayPath(sourcePath);
  const install = deployedBytes === undefined;
  const changed = text !== deployed;

  if (!ctx.dryRun) {
    if (!sameBytes(yield* readYamlBytes(target), deployedBytes)) {
      return yield* changedDuringSync(target);
    }
    if (changed) {
      const createOnly = install;
      yield* mutationRegion(
        Effect.gen(function* () {
          if (!install) {
            const live = yield* readYamlBytes(target);
            if (live === undefined || !sameBytes(live, deployedBytes)) {
              return yield* changedDuringSync(target);
            }
            yield* replaceFile(`${target}.bak`, live, { mode: 0o600 });
            const beforePublish = yield* readYamlBytes(target);
            if (!sameBytes(beforePublish, deployedBytes)) {
              return yield* changedDuringSync(target);
            }
          }
          yield* replaceFile(target, text, { mode: 0o600, createOnly }).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "AlreadyExists" && error.reason.method === "link",
              () => Effect.fail(changedDuringSync(target)),
            ),
          );
          return undefined;
        }),
      );
    }
  }

  if (install) {
    if (ctx.dryRun) yield* echo(`[dry-run] cp ${source} -> ${target}`);
    else yield* change(`omp ${name} installed`);
  } else if (!changed || !mergeChanged) {
    yield* verbose(`omp ${name} already in sync`);
  } else if (ctx.dryRun) {
    yield* echo(`[dry-run] merge ${source} -> ${target} (backup at ${target}.bak)`);
  } else {
    yield* change(`omp ${name} merged (backup at ${name}.bak)`);
  }
  if (!ctx.dryRun && changed && (install || mergeChanged)) ctx.nextStepTriggers.ompRestart = true;

  if (removals !== undefined) {
    const { pruned, hadMapping } = removals;
    if (pruned.length === 0) {
      if (hadMapping || !ctx.dryRun) yield* verbose("omp config.yml carries no retired entries");
    } else if (ctx.dryRun) {
      yield* echo(`[dry-run] prune ${target}: ${pruned.join(", ")}`);
    } else {
      const backupNote = mergeChanged ? "" : " (backup at config.yml.bak)";
      yield* change(
        `omp config.yml pruned ${pruned.length} retired entr(ies): ${pruned.join(", ")}${backupNote}`,
      );
    }
  }
  return !ctx.dryRun && !install && changed;
});

export const prepareMergedYaml = Effect.fn("prepareMergedYaml")(function* (
  sourcePath: OmpTextPayloadPath,
  target: string,
  merge: (sotText: string, deployedText: string) => Result.Result<string, OmpYamlInvalid>,
) {
  const deployedBytes = yield* readBytesIfExists(target);
  const deployed = deployedBytes === undefined ? undefined : decodeUtf8KeepingBom(deployedBytes);
  const sot = payloadText(sourcePath);
  const text = deployed === undefined ? sot : yield* Effect.fromResult(merge(sot, deployed));
  return {
    sourcePath,
    target,
    deployed,
    deployedBytes,
    text,
    mergeChanged: text !== deployed,
  } satisfies YamlDeployment;
});

export const syncMergedYaml = Effect.fn("syncMergedYaml")(function* (
  ctx: Ctx,
  sourcePath: OmpTextPayloadPath,
  target: string,
  merge: (sotText: string, deployedText: string) => Result.Result<string, OmpYamlInvalid>,
) {
  const plan = yield* prepareMergedYaml(sourcePath, target, merge);
  return yield* deployYaml(ctx, plan);
});
