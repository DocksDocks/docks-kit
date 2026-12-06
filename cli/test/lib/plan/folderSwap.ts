/**
 * A file service for the round commands in process that replaces an inputs folder while the command reads it, for the
 * cases of the folder identity check (D8, T5.2).
 */
import { cpSync, renameSync, statSync } from "node:fs";

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { PlanFiles } from "../../../src/plan/services";

/** The device and the inode of `path`, as the folder identity of the commands names them. */
export const identityOf = (path: string): string => {
  const stats = statSync(path, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
};

/**
 * The live file service, whose first read of a regular file first replaces `folder` with a real copy that holds the
 * same files: the folder moves to `<folder>.moved`, and a copy of it takes its name. Every read then reads the copy.
 * `copy` gives the identity of the copy once it exists.
 */
export function replacedOnFirstRead(folder: string): {
  readonly layer: Layer.Layer<PlanFiles>;
  readonly copy: () => string | undefined;
} {
  let copy: string | undefined;
  const layer = Layer.effect(
    PlanFiles,
    Effect.gen(function* () {
      const files = yield* PlanFiles;
      return PlanFiles.of({
        ...files,
        regularFileBytes: (path) =>
          Effect.suspend(() => {
            if (copy === undefined) {
              renameSync(folder, `${folder}.moved`);
              cpSync(`${folder}.moved`, folder, { recursive: true });
              copy = identityOf(folder);
            }
            return files.regularFileBytes(path);
          }),
      });
    }),
  ).pipe(Layer.provide(PlanFiles.layer.pipe(Layer.provide(BunServices.layer))));
  return { layer, copy: () => copy };
}
