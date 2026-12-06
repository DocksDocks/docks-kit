/**
 * File services for the round commands in process that replace an inputs folder while the command reads or lists it,
 * for the cases of the folder identity check (D8, T5.2).
 */
import { cpSync, mkdirSync, renameSync, statSync, symlinkSync } from "node:fs";

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { PlanFiles } from "../../../src/plan/services";
import { FileError } from "../../../src/plan/types";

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

/** The error of a folder that its listing may not read, as a folder without the read permission gives it. */
export const LISTING_DENIED = new FileError({
  message: "EACCES: permission denied, scandir",
  code: "EACCES",
});

/**
 * The live file service, whose listing of a folder fails with `LISTING_DENIED`. With `replace`, the listing first
 * replaces `folder` with a link to a folder beside it, as if the link led to a folder that the caller cannot list:
 * the folder moves to `<folder>.moved`, and the link takes its name.
 */
export function deniedListing(folder: string, replace: boolean): Layer.Layer<PlanFiles> {
  return Layer.effect(
    PlanFiles,
    Effect.gen(function* () {
      const files = yield* PlanFiles;
      return PlanFiles.of({
        ...files,
        folderEntryCount: () =>
          Effect.suspend(() => {
            if (replace) {
              renameSync(folder, `${folder}.moved`);
              mkdirSync(`${folder}.unlisted`);
              symlinkSync(`${folder}.unlisted`, folder);
            }
            return Effect.fail(LISTING_DENIED);
          }),
      });
    }),
  ).pipe(Layer.provide(PlanFiles.layer.pipe(Layer.provide(BunServices.layer))));
}
