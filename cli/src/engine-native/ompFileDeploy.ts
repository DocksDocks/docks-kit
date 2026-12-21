import { basename } from "node:path";
import { Effect, FileSystem, Option, Schema, type Result } from "effect";

import { payloadDisplayPath, payloadText } from "../payload";
import type { PayloadPath } from "../payloadSource";
import { replaceFile, replaceFileKeepingOwner } from "./atomicWrite";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import type { OmpYamlInvalid } from "./ompYaml";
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
});

export const ensureDirectory = Effect.fn("ensureDirectory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* mutationRegion(
    Effect.andThen(
      fs.makeDirectory(directory, { recursive: true, mode: 0o700 }),
      fs.chmod(directory, 0o700),
    ),
  );
});

export const backupPrivateFile = Effect.fn("backupPrivateFile")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const backup = `${target}.bak`;
  yield* mutationRegion(Effect.andThen(fs.copyFile(target, backup), fs.chmod(backup, 0o600)));
});

export const syncWholeFile = Effect.fn("syncWholeFile")(function* (
  ctx: Ctx,
  sourcePath: OmpTextPayloadPath,
  target: string,
  alreadyMessage: string,
  syncedMessage: string,
) {
  const { change, echo, verbose } = ctx.services.logger;
  const source = payloadDisplayPath(sourcePath);
  const content = payloadText(sourcePath);

  if (ctx.dryRun) {
    yield* echo(`[dry-run] cp ${source} -> ${target}`);
    return;
  }

  if ((yield* pathExists(target)) && (yield* readTextKeepingBom(target)) === content) {
    yield* verbose(alreadyMessage);
    return;
  }

  if (yield* pathExists(target)) {
    yield* backupPrivateFile(target);
    yield* refuseUnreplaceable(target);
  }
  yield* replaceFileKeepingOwner(target, content, { mode: 0o600 }).pipe(
    Effect.catchTag("OwnerNotKept", () =>
      Effect.fail(
        new OmpTargetRefused({
          message: `${target} has an owner or group that sync cannot keep; sync does not replace it. Run docks-kit sync as its owner, or give the file to the sync user, then run docks-kit sync again`,
        }),
      ),
    ),
  );
  yield* change(syncedMessage);
  ctx.nextStepTriggers.ompRestart = true;
});

const configExists = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(target).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );
});

export const syncMergedYaml = Effect.fn("syncMergedYaml")(function* (
  ctx: Ctx,
  sourcePath: OmpTextPayloadPath,
  target: string,
  merge: (sotText: string, deployedText: string) => Result.Result<string, OmpYamlInvalid>,
) {
  const { change, echo, verbose } = ctx.services.logger;
  const source = payloadDisplayPath(sourcePath);
  const sotText = payloadText(sourcePath);
  const name = basename(sourcePath);

  const config = sourcePath === "SoT/.omp/config.yml";
  const exists = yield* config ? configExists(target) : pathExists(target);
  if (!exists) {
    if (ctx.dryRun) {
      yield* echo(`[dry-run] cp ${source} -> ${target}`);
      return false;
    }
    yield* replaceFile(target, sotText, { mode: 0o600, createOnly: config }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists" && error.reason.method === "link",
        () =>
          Effect.fail(
            new OmpTargetRefused({
              message: `${target} changed during sync. Check the file, then run docks-kit sync again`,
            }),
          ),
      ),
    );
    yield* change(`omp ${name} installed`);
    ctx.nextStepTriggers.ompRestart = true;
    return false;
  }

  const deployedText = yield* readTextKeepingBom(target);
  const merged = yield* Effect.fromResult(merge(sotText, deployedText));
  if (merged === deployedText) {
    yield* verbose(`omp ${name} already in sync`);
    return false;
  }
  if (ctx.dryRun) {
    yield* echo(`[dry-run] merge ${source} -> ${target} (backup at ${target}.bak)`);
    return false;
  }

  yield* backupPrivateFile(target);

  yield* replaceFile(target, merged, { mode: 0o600 });
  yield* change(`omp ${name} merged (backup at ${name}.bak)`);
  ctx.nextStepTriggers.ompRestart = true;
  return true;
});
