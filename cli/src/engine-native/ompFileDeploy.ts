import { basename } from "node:path";
import { Effect, FileSystem, type Result } from "effect";

import { payloadDisplayPath, payloadText } from "../payload";
import type { PayloadPath } from "../payloadSource";
import { replaceFile } from "./atomicWrite";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import type { OmpYamlInvalid } from "./ompYaml";
import { mutationRegion } from "./signalGuard";

export type OmpTextPayloadPath = Extract<PayloadPath, `SoT/.omp/${string}`>;

export const ensureDirectory = Effect.fn("ensureDirectory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* mutationRegion(
    Effect.andThen(
      fs.makeDirectory(directory, { recursive: true, mode: 0o700 }),
      fs.chmod(directory, 0o700),
    ),
  );
});

const writePrivateFile = Effect.fnUntraced(function* (target: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* mutationRegion(
    Effect.andThen(fs.writeFileString(target, content, { mode: 0o600 }), fs.chmod(target, 0o600)),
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

  if (yield* pathExists(target)) yield* backupPrivateFile(target);
  yield* writePrivateFile(target, content);
  yield* change(syncedMessage);
  ctx.nextStepTriggers.ompRestart = true;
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

  if (!(yield* pathExists(target))) {
    if (ctx.dryRun) {
      yield* echo(`[dry-run] cp ${source} -> ${target}`);
      return false;
    }
    yield* writePrivateFile(target, sotText);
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
