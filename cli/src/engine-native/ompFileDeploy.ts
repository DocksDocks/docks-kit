/**
 * EngineNative omp file deploy: private file modes, whole-file sync, and
 * merged-YAML sync for the agent directory. Split from ompSync.ts; the
 * orchestration still lives there.
 *
 * Each write or copy with its chmod and each directory creation with its
 * chmod is one started mutation (`signalGuard.ts mutationRegion`): neither an
 * interrupt nor a handled signal ends the run between the two calls.
 */
import { basename } from "node:path";
import { Effect, FileSystem, type Result } from "effect";

import { payloadDisplayPath, payloadText, type PayloadPath } from "../payload";
import { replaceFile } from "./atomicWrite";
import { bridgeSync } from "./bridge";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import type { OmpYamlInvalid } from "./ompYaml";
import { mutationRegion } from "./signalGuard";

export type OmpTextPayloadPath = Extract<PayloadPath, `SoT/.omp/${string}`>;

// ------------------------------------------------------------ file modes ----

/**
 * `makeDirectory` and `writeFileString` apply their `mode` only when they
 * create the path, so an existing world-readable directory or file would keep
 * its mode. The explicit chmod reproduces `install -d -m 0700` /
 * `install -m 0600`.
 */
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

// --------------------------------------------------------------- config ----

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
    yield* bridgeSync("logger", () => echo(`[dry-run] cp ${source} -> ${target}`));
    return;
  }

  if ((yield* pathExists(target)) && (yield* readTextKeepingBom(target)) === content) {
    yield* bridgeSync("logger", () => verbose(alreadyMessage));
    return;
  }
  // Probe again: another writer can create or remove the file after the comparison probe.
  if (yield* pathExists(target)) yield* backupPrivateFile(target);
  yield* writePrivateFile(target, content);
  yield* bridgeSync("logger", () => change(syncedMessage));
  ctx.nextStepTriggers.ompRestart = true;
});

/**
 * Merges the SoT YAML into the deployed file. Succeeds with true when this
 * call wrote `<target>.bak`, so a later pass on the same file in this sync
 * keeps that pre-sync backup instead of replacing it with the merged bytes.
 */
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
      yield* bridgeSync("logger", () => echo(`[dry-run] cp ${source} -> ${target}`));
      return false;
    }
    yield* writePrivateFile(target, sotText);
    yield* bridgeSync("logger", () => change(`omp ${name} installed`));
    ctx.nextStepTriggers.ompRestart = true;
    return false;
  }

  const deployedText = yield* readTextKeepingBom(target);
  const merged = yield* Effect.fromResult(merge(sotText, deployedText));
  if (merged === deployedText) {
    yield* bridgeSync("logger", () => verbose(`omp ${name} already in sync`));
    return false;
  }
  if (ctx.dryRun) {
    yield* bridgeSync("logger", () =>
      echo(`[dry-run] merge ${source} -> ${target} (backup at ${target}.bak)`),
    );
    return false;
  }

  yield* backupPrivateFile(target);
  // replaceFile writes through a symlinked config.yml or models.yml, so the link stays.
  yield* mutationRegion(
    bridgeSync("replaceFile", () => replaceFile(target, merged, { mode: 0o600 })),
  );
  yield* bridgeSync("logger", () => change(`omp ${name} merged (backup at ${name}.bak)`));
  ctx.nextStepTriggers.ompRestart = true;
  return true;
});
