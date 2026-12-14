/**
 * File services for the round commands in process that replace an inputs folder while the command reads or lists it,
 * for the cases of the folder identity check (D8, T5.2).
 */
import { cpSync, mkdirSync, renameSync, statSync, symlinkSync } from "node:fs";
import { basename } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { PlanFiles } from "../../../src/plan/services";
import { FileError } from "../../../src/fileOperation";

type Files = Parameters<typeof PlanFiles.of>[0];

/** The device and the inode of `path`, as the folder identity of the commands names them. */
export const identityOf = (path: string): string => {
  const stats = statSync(path, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
};

/** The error of a path that the caller may not read, as a missing read or search permission gives it. */
export const ACCESS_DENIED = new FileError({
  message: "EACCES: permission denied",
  code: "EACCES",
});

// The live file service with the operations of `override` in place of its own.
const overridden = (override: (files: Files) => Partial<Files>): Layer.Layer<PlanFiles> =>
  Layer.effect(
    PlanFiles,
    Effect.gen(function* () {
      const files = yield* PlanFiles;
      return PlanFiles.of({ ...files, ...override(files) });
    }),
  ).pipe(Layer.provide(PlanFiles.layer.pipe(Layer.provide(BunServices.layer))));

// Replace `folder` with a real copy that holds the same files, and return the identity of the copy: the folder moves
// to `<folder>.moved`, and a copy of it takes its name.
const replaceWithCopy = (folder: string): string => {
  renameSync(folder, `${folder}.moved`);
  cpSync(`${folder}.moved`, folder, { recursive: true });
  return identityOf(folder);
};

// Replace `folder` with a link to an empty folder beside it, as if the link led to a folder that the caller cannot
// read: the folder moves to `<folder>.moved`, and the link takes its name.
const replaceWithLink = (folder: string): void => {
  renameSync(folder, `${folder}.moved`);
  mkdirSync(`${folder}.unlisted`);
  symlinkSync(`${folder}.unlisted`, folder);
};

/**
 * The live file service, whose first read of a regular file first replaces `folder` with a real copy that holds the
 * same files; every read then reads the copy. `copy` gives the identity of the copy once it exists.
 */
export function replacedOnFirstRead(folder: string): {
  readonly layer: Layer.Layer<PlanFiles>;
  readonly copy: () => string | undefined;
} {
  let copy: string | undefined;
  const layer = overridden((files) => ({
    regularFileBytes: (path) =>
      Effect.suspend(() => {
        copy ??= replaceWithCopy(folder);
        return files.regularFileBytes(path);
      }),
  }));
  return { layer, copy: () => copy };
}

/**
 * The live file service, whose listing of a folder first replaces `folder` with a real copy that holds the same files
 * and then lists the copy, so that the listing succeeds with the count of the folder. `copy` gives the identity of the
 * copy once it exists.
 */
export function replacedOnListing(folder: string): {
  readonly layer: Layer.Layer<PlanFiles>;
  readonly copy: () => string | undefined;
} {
  let copy: string | undefined;
  const layer = overridden((files) => ({
    folderEntryCount: (path) =>
      Effect.suspend(() => {
        copy ??= replaceWithCopy(folder);
        return files.folderEntryCount(path);
      }),
  }));
  return { layer, copy: () => copy };
}

/**
 * The live file service, whose read of the file `name` of the folder fails with `ACCESS_DENIED`. With `replace`, the
 * read first replaces `folder` with a link to a folder that it may not read, as a read through that link would fail.
 */
export function deniedRead(folder: string, name: string, replace: boolean): Layer.Layer<PlanFiles> {
  let replaced = false;
  return overridden((files) => ({
    regularFileBytes: (path) =>
      Effect.suspend(() => {
        if (basename(Buffer.isBuffer(path) ? path.toString("latin1") : path) !== name)
          return files.regularFileBytes(path);
        if (replace && !replaced) {
          replaced = true;
          replaceWithLink(folder);
        }
        return Effect.fail(ACCESS_DENIED);
      }),
  }));
}

/**
 * The live file service, whose listing of a folder fails with `ACCESS_DENIED`. With `replace`, the listing first
 * replaces `folder` with a link to a folder that it may not list.
 */
export function deniedListing(folder: string, replace: boolean): Layer.Layer<PlanFiles> {
  return overridden(() => ({
    folderEntryCount: () =>
      Effect.suspend(() => {
        if (replace) replaceWithLink(folder);
        return Effect.fail(ACCESS_DENIED);
      }),
  }));
}
