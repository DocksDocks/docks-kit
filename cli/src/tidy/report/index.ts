import { Cause, Effect, type FileSystem } from "effect";

import { rawPlatform } from "../../engine-native/os";
import { agentRoots, normalizePath } from "../fs";
import {
  causeMessage,
  createTidyCache,
  type DockerAccess,
  type TidyCache,
  type TidyHost,
  type TidyInputs,
} from "../types";
import {
  FS_CONCURRENCY,
  sizeLines,
  TEMP_ROOTS,
  type SectionLines,
  type TidyReportSection,
} from "./shared";
import {
  CACHES,
  gitSection,
  globalSection,
  HISTORIES,
  scheduledSection,
  trashSection,
} from "./storage";
import { dockerSection, memorySection, processSection, temporarySection } from "./system";

export type { TidyReportSection } from "./shared";

function section(
  title: string,
  build: SectionLines,
): Effect.Effect<TidyReportSection | undefined, never, FileSystem.FileSystem> {
  return build.pipe(
    Effect.map((lines) => (lines.length === 0 ? undefined : { title, lines })),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({ title, lines: [`unavailable: ${causeMessage(cause)}`] }),
    ),
  );
}

export const buildTidyReport = Effect.fn("buildTidyReport")(function* (
  inputs: TidyInputs,
  host: TidyHost,
  docker: DockerAccess,
  sharedCache?: TidyCache,
): Effect.fn.Return<ReadonlyArray<TidyReportSection>, never, FileSystem.FileSystem> {
  if (rawPlatform() === "win32") {
    return [{ title: "Report", lines: ["docks-kit tidy --report supports Linux and macOS"] }];
  }
  const cache = sharedCache ?? createTidyCache();
  const now = host.now();
  const [roots, rows, normalizedTempRoots] = yield* Effect.all(
    [
      agentRoots(inputs, cache),
      host
        .processes()
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.undefined,
          ),
        ),
      Effect.forEach(TEMP_ROOTS, (root) => normalizePath(root, cache), {
        concurrency: FS_CONCURRENCY,
      }),
    ],
    { concurrency: "unbounded" },
  );
  const home = roots.home;

  const territory: Array<string> = [];
  for (const root of [roots.worktreeRoot, roots.scratchRoot]) {
    if (root !== undefined) territory.push(root);
  }
  TEMP_ROOTS.forEach((root, index) => {
    territory.push(root, normalizedTempRoots[index]);
  });
  const sections = yield* Effect.all(
    [
      section("Memory", memorySection(rows, host)),
      section("Temporary directories", temporarySection(host, now, cache)),
      section("Processes", processSection(rows, territory, host, cache)),
      section("Docker", dockerSection(host, docker)),
      section("Package and tool caches", sizeLines(CACHES, home, host)),
      section("Trash", trashSection(home, host)),
      section("Git", gitSection(inputs, roots.worktreeRoot, host, cache)),
      section("Agent histories", sizeLines(HISTORIES, home, host)),
      section("Scheduled jobs and services", scheduledSection(home, host, now)),
      section("Global installs", globalSection(home, host, now)),
    ],
    { concurrency: "unbounded" },
  );
  return sections.filter((entry): entry is TidyReportSection => entry !== undefined);
});
