import { join } from "node:path";

import { Effect, FileSystem, Option, Schema } from "effect";

import { runBounded } from "../../engine-native/boundedPool";
import { errnoCode } from "../../engine-native/errorText";
import { nodeError } from "../../engine-native/fileText";
import { lstatOrUndefined, sortedEntries } from "../fs";
import { DAY_MS, firstLine, HOUR_MS, type TidyFailure, type TidyHost } from "../types";

export interface TidyReportSection {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
}

export class ReportSectionFailed extends Schema.TaggedError<
  ReportSectionFailed,
  { readonly brand: unique symbol }
>()("ReportSectionFailed", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type SectionLines = Effect.Effect<
  ReadonlyArray<string>,
  TidyFailure | ReportSectionFailed,
  FileSystem.FileSystem
>;

export const REPORT_PROCESS_AGE_MS = 12 * HOUR_MS;
export const RECENT_MS = 30 * DAY_MS;
export const TEMP_ENTRY_COUNT = 5;
export const TEMP_ROOTS = ["/tmp", "/var/tmp"] as const;
export const FS_CONCURRENCY = 16;

export function formatKb(kb: number): string {
  return kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${(kb / 1024).toFixed(1)} MB`;
}

export function formatAge(ms: number): string {
  return ms < 2 * DAY_MS ? `${Math.floor(ms / HOUR_MS)} h` : `${Math.floor(ms / DAY_MS)} d`;
}

export function mtimeMs(info: { readonly mtime: Option.Option<Date> }): number | undefined {
  return Option.getOrUndefined(Option.map(info.mtime, (mtime) => mtime.getTime()));
}

export const sizeKb = Effect.fnUntraced(function* (path: string, host: TidyHost) {
  const result = yield* host.run("du", ["-sk", path]);
  const kb = Number.parseInt(result.stdout.trim().split(/\s+/)[0] ?? "", 10);
  if (Number.isFinite(kb)) return kb;
  return yield* new ReportSectionFailed({
    message: result.missing ? "du is not on PATH" : `du ${path}: ${firstLine(result)}`,
  });
});

const isMissingPath = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.as(false),
    Effect.catchTag("PlatformError", (error) =>
      Effect.succeed(error.reason._tag === "NotFound" || errnoCode(nodeError(error)) === "ENOENT"),
    ),
  );
});

const optionalTempSizeKb = Effect.fnUntraced(function* (path: string, host: TidyHost) {
  const result = yield* host.run("du", ["-sk", "--", path]);
  if (result.missing) {
    return yield* new ReportSectionFailed({ message: "du is not on PATH" });
  }
  const kb = Number.parseInt(result.stdout.trim().split(/\s+/)[0] ?? "", 10);
  if (Number.isFinite(kb)) return kb;
  if (yield* isMissingPath(path)) return undefined;
  return yield* new ReportSectionFailed({ message: `du ${path}: ${firstLine(result)}` });
});

export const measureTempDirectorySizes = Effect.fnUntraced(function* (
  groups: ReadonlyArray<ReadonlyArray<string>>,
  host: TidyHost,
): Effect.fn.Return<Map<string, number>, TidyFailure | ReportSectionFailed, FileSystem.FileSystem> {
  const paths = groups.flat();
  const sizes = yield* runBounded(
    paths.map((path) => optionalTempSizeKb(path, host)),
    3,
  );
  const combined = new Map<string, number>();
  paths.forEach((path, index) => {
    const kb = sizes[index];
    if (kb !== undefined) combined.set(path, kb);
  });
  return combined;
});

export const sizeLines = Effect.fnUntraced(function* (
  entries: ReadonlyArray<{ readonly path: string; readonly hint?: string }>,
  home: string,
  host: TidyHost,
) {
  const resolved = entries.map((entry) => ({
    ...entry,
    path: entry.path.startsWith("/") ? entry.path : join(home, entry.path),
  }));
  const stats = yield* Effect.forEach(resolved, (entry) => lstatOrUndefined(entry.path), {
    concurrency: FS_CONCURRENCY,
  });
  const present = resolved.filter((_, index) => stats[index]?.type === "Directory");
  const sizes = yield* runBounded(
    present.map((entry) => sizeKb(entry.path, host)),
    3,
  );
  const hints = [
    ...new Set(present.flatMap((entry) => (entry.hint === undefined ? [] : [entry.hint]))),
  ];
  return [
    ...present.map((entry, index) => `${formatKb(sizes[index])}  ${entry.path}`),
    ...hints.map((hint) => `hint: ${hint}`),
  ];
});

export const recentNames = Effect.fnUntraced(function* (
  directory: string,
  now: number,
  keep: (name: string) => boolean,
) {
  const candidates = (yield* sortedEntries(directory)).filter(keep);
  const statsList = yield* Effect.forEach(
    candidates,
    (name) => lstatOrUndefined(join(directory, name)),
    { concurrency: FS_CONCURRENCY },
  );
  const names: Array<string> = [];
  candidates.forEach((name, index) => {
    const stats = statsList[index];
    const mtime = stats === undefined ? undefined : mtimeMs(stats);
    if (mtime !== undefined && now - mtime <= RECENT_MS) names.push(name);
  });
  return names;
});
