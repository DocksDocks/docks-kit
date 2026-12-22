import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, format, isAbsolute, resolve } from "node:path";
import { Cause, Effect, Exit, FileSystem, Option, Schema } from "effect";
import { PlatformError } from "effect/PlatformError";

import { nodeError } from "./fileText";
import { processExited } from "./processes";
import { mutationRegion } from "./signalGuard";

const MAX_NAME_BYTES = 255;

const TEMPORARY_NAME = /^(.+)\.([1-9][0-9]*)\.[0-9a-f]{16}\.tmp$/;

const SHORT_TARGET = /^\.([0-9a-f]{16})$/;

export interface ReplaceFileOptions {
  readonly mode?: number;
  readonly createOnly?: boolean;
  readonly sweepStaleTemporaries?: boolean;
}

const writeTarget = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const isLink = yield* fs.lstat(target).pipe(
    Effect.map((info) => info.type === "SymbolicLink"),
    Effect.orElseSucceed(() => false),
  );
  if (!isLink) return target;
  return yield* fs
    .realPath(target)
    .pipe(
      Effect.catch(() => Effect.map(fs.readLink(target), (link) => resolve(dirname(target), link))),
    );
});

const missingAsNull = <A>(lookup: Effect.Effect<A, PlatformError>) =>
  Effect.catchIf(
    lookup,
    (error) => error.reason._tag === "NotFound",
    () => Effect.succeed(null),
  );

const firstInstallTarget = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  let file = target;
  for (;;) {
    const info = yield* missingAsNull(fs.lstat(file));
    if (info?.type !== "SymbolicLink") return file;
    const resolved = yield* missingAsNull(fs.realPath(file));
    if (resolved !== null) return resolved;

    const link = yield* fs.readLink(file);
    file = isAbsolute(link) ? link : format({ dir: dirname(file), base: link });
  }
});

interface ReplacedFile {
  readonly permissionBits: number;
  readonly uid: number | undefined;
  readonly gid: number | undefined;
}

const replacedFile = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(file).pipe(
    Effect.map((info): ReplacedFile | undefined => ({
      permissionBits: info.mode & 0o777,
      uid: Option.getOrUndefined(info.uid),
      gid: Option.getOrUndefined(info.gid),
    })),
    Effect.orElseSucceed(() => undefined),
  );
});

class OwnerNotKept extends Schema.TaggedError<OwnerNotKept, { readonly brand: unique symbol }>()(
  "OwnerNotKept",
  {
    file: Schema.String,
  },
) {}

type OwnerDenied<E> = (file: string) => Effect.Effect<void, E>;

const keepOwner = <E>(
  file: string,
  temporary: string,
  { uid, gid }: ReplacedFile,
  ownerDenied: OwnerDenied<E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (uid === undefined || gid === undefined) return;
    const written = yield* fs.stat(temporary);
    if (Option.getOrUndefined(written.uid) === uid && Option.getOrUndefined(written.gid) === gid) {
      return;
    }
    yield* fs.chown(temporary, uid, gid).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "PermissionDenied",
        () => ownerDenied(file),
      ),
    );
  });

function nameTag(name: string): string {
  return createHash("sha256").update(name).digest("hex").slice(0, 16);
}

function temporaryPath(file: string): string {
  const unique = randomBytes(8).toString("hex");
  const long = `${file}.${process.pid}.${unique}.tmp`;
  if (Buffer.byteLength(basename(long)) <= MAX_NAME_BYTES) return long;
  return format({
    dir: dirname(file),
    base: `.${nameTag(basename(file))}.${process.pid}.${unique}.tmp`,
  });
}

type TemporaryTarget =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "tag"; readonly tag: string };

interface TemporaryName {
  readonly target: TemporaryTarget;
  readonly pid: number;
}

function parseTemporaryName(entry: string): TemporaryName | undefined {
  const match = TEMPORARY_NAME.exec(entry);
  if (match === null) return undefined;
  const [, target = "", digits = ""] = match;
  const pid = Number(digits);
  if (!Number.isSafeInteger(pid)) return undefined;
  const short = SHORT_TARGET.exec(target);
  return {
    target: short === null ? { kind: "name", name: target } : { kind: "tag", tag: short[1] ?? "" },
    pid,
  };
}

export const isLiveTemporaryFile = Effect.fnUntraced(function* (
  entry: string,
  exitedPids: Map<number, boolean> = new Map(),
) {
  const parsed = parseTemporaryName(entry);
  if (parsed === undefined) return false;
  if (parsed.pid === process.pid) return true;
  let exited = exitedPids.get(parsed.pid);
  if (exited === undefined) {
    exited = yield* processExited(parsed.pid);
    exitedPids.set(parsed.pid, exited);
  }
  return !exited;
});

const removeStaleTemporaries = Effect.fnUntraced(function* (
  dir: string,
  owns: (target: TemporaryTarget) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  const exitedPids = new Map<number, boolean>();
  for (const entry of entries) {
    const parsed = parseTemporaryName(entry);
    if (parsed === undefined || parsed.pid === process.pid || !owns(parsed.target)) continue;
    const path = format({ dir, base: entry });
    const regular = yield* fs.lstat(path).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (!regular) continue;
    let exited = exitedPids.get(parsed.pid);
    if (exited === undefined) {
      exited = yield* processExited(parsed.pid);
      exitedPids.set(parsed.pid, exited);
    }
    if (!exited) continue;

    yield* fs.remove(path).pipe(Effect.ignore);
  }
});

const removeStaleTemporariesOf = (file: string) => {
  const name = basename(file);
  const tag = nameTag(name);
  return removeStaleTemporaries(dirname(file), (target) =>
    target.kind === "name" ? target.name === name : target.tag === tag,
  );
};

export const sweepStaleTemporariesForFiles = Effect.fnUntraced(function* (
  files: ReadonlyArray<string>,
  options: { readonly resolved?: boolean } = {},
) {
  if (files.length === 0) return;
  const resolved = options.resolved
    ? files
    : yield* Effect.forEach(files, writeTarget, { concurrency: 16 });
  const byDir = new Map<string, { readonly names: Set<string>; readonly tags: Set<string> }>();
  for (const file of resolved) {
    const dir = dirname(file);
    const name = basename(file);
    let group = byDir.get(dir);
    if (group === undefined) {
      group = { names: new Set(), tags: new Set() };
      byDir.set(dir, group);
    }
    group.names.add(name);
    group.tags.add(nameTag(name));
  }
  yield* Effect.forEach(
    [...byDir.entries()],
    ([dir, { names, tags }]) =>
      removeStaleTemporaries(dir, (target) =>
        target.kind === "name" ? names.has(target.name) : tags.has(target.tag),
      ),
    { concurrency: 16, discard: true },
  );
});

function errorSyscall(error: unknown): unknown {
  return typeof error === "object" && error !== null && "syscall" in error
    ? error.syscall
    : undefined;
}

const replaceWith = <E>(
  target: string,
  content: string | Uint8Array,
  options: ReplaceFileOptions,
  ownerDenied: OwnerDenied<E>,
) =>
  mutationRegion(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* options.createOnly ? firstInstallTarget(target) : writeTarget(target);
      const replaced = options.createOnly ? undefined : yield* replacedFile(file);
      const mode = options.mode ?? replaced?.permissionBits;
      const temporary = temporaryPath(file);
      const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const written = yield* Effect.exit(
        Effect.gen(function* () {
          yield* fs.writeFile(
            temporary,
            data,
            mode === undefined ? { flag: "wx" } : { flag: "wx", mode },
          );

          if (mode !== undefined) yield* fs.chmod(temporary, mode);
          if (options.createOnly) {
            yield* fs.link(temporary, file);
          } else {
            if (replaced !== undefined) yield* keepOwner(file, temporary, replaced, ownerDenied);
            yield* fs.rename(temporary, file);
          }
        }),
      );
      if (Exit.isFailure(written)) {
        const failure = written.cause.reasons.find(Cause.isFailReason);
        const openFailed =
          failure !== undefined &&
          failure.error instanceof PlatformError &&
          errorSyscall(nodeError(failure.error)) === "open";
        if (!openFailed) yield* fs.remove(temporary).pipe(Effect.ignore);
        return yield* Effect.failCause(written.cause);
      }
      if (options.createOnly) {
        yield* fs.remove(temporary).pipe(Effect.retry({ times: 1 }), Effect.ignore);
      }
      if (options.sweepStaleTemporaries !== false) {
        yield* removeStaleTemporariesOf(file);
      }
      return file;
    }),
  );

export const replaceFile = (
  target: string,
  content: string | Uint8Array,
  options: ReplaceFileOptions = {},
) => Effect.asVoid(replaceWith(target, content, options, () => Effect.void));

export const replaceFileTarget = (
  target: string,
  content: string | Uint8Array,
  options: ReplaceFileOptions = {},
) => replaceWith(target, content, options, () => Effect.void);

export const replaceFileKeepingOwner = (
  target: string,
  content: string | Uint8Array,
  options: ReplaceFileOptions = {},
) =>
  Effect.asVoid(
    replaceWith(target, content, options, (file) => Effect.fail(new OwnerNotKept({ file }))),
  );
