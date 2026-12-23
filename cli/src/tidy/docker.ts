import { Effect } from "effect";

import type { ProcessStopFailed } from "../engine-native/exec";
import { normalizePath } from "./fs";
import {
  CWD_READ_CONCURRENCY,
  firstLine,
  type DockerAccess,
  type DockerRunner,
  type TidyCache,
  type TidyHost,
} from "./types";

export const DOCKER_PS_FORMAT =
  '{{.ID}}\\t{{.State}}\\t{{.Label "com.docker.compose.project"}}\\t{{.Label "com.docker.compose.project.working_dir"}}';

export function isLocalDockerEndpoint(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || char === "\\") return false;
  }
  return /^unix:\/\/\/.+$/.test(value) || /^npipe:\/\/\/\/\.\/pipe\/[^/]+$/.test(value);
}

export const resolveDockerAccess = Effect.fnUntraced(function* (
  host: TidyHost,
): Effect.fn.Return<DockerAccess, ProcessStopFailed> {
  const result = yield* host.dockerEndpoint();
  if (result.missing) return { kind: "missing", reason: firstLine(result) };
  const endpoint = result.code === 0 ? result.stdout.trim() : "";
  return isLocalDockerEndpoint(endpoint)
    ? { kind: "local", endpoint }
    : { kind: "not-local", endpoint };
});

export function notLocalMessage(endpoint: string): string {
  return `docker endpoint ${endpoint === "" ? "<empty>" : endpoint} is not local`;
}

export function localDocker(host: TidyHost, access: DockerAccess): DockerRunner | undefined {
  if (access.kind !== "local" || !isLocalDockerEndpoint(access.endpoint)) return undefined;
  const endpoint = access.endpoint;
  return (args) => host.docker(["--host", endpoint, ...args]);
}

export interface ContainerRow {
  readonly id: string;
  readonly state: string;
  readonly project: string;
  readonly workingDir: string;
}

export const parseContainerRows = Effect.fnUntraced(function* (stdout: string, cache?: TidyCache) {
  const parsed: Array<{
    readonly id: string;
    readonly state: string;
    readonly project: string;
    readonly rawDir: string;
  }> = [];
  for (const line of stdout.split("\n")) {
    const [id = "", state = "", project = "", workingDir = ""] = line.trim().split("\t");
    if (id === "" || workingDir.trim() === "") continue;
    parsed.push({ id, state, project, rawDir: workingDir.trim() });
  }
  return yield* Effect.forEach(
    parsed,
    (row) =>
      normalizePath(row.rawDir, cache).pipe(
        Effect.map((workingDir) => ({
          id: row.id,
          state: row.state,
          project: row.project,
          workingDir,
        })),
      ),
    { concurrency: CWD_READ_CONCURRENCY },
  );
});

export const removeProjectNetworks = Effect.fnUntraced(function* (
  projects: ReadonlyArray<string>,
  runDocker: DockerRunner,
) {
  const unique = [...new Set(projects.filter((project) => project !== ""))];
  for (const project of unique) {
    const list = yield* runDocker([
      "network",
      "ls",
      "-q",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ]);
    const ids =
      list.code === 0
        ? list.stdout
            .split("\n")
            .map((id) => id.trim())
            .filter((id) => id !== "")
        : [];
    if (ids.length > 0) yield* runDocker(["network", "rm", ...ids]);
  }
});
