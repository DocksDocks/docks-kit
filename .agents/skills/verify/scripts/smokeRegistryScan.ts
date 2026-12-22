import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Result } from "effect";
import { endpointKindFor } from "../../../../cli/talk/transport/endpoint.ts";
import {
  decodeEntry,
  describeFailure,
  ENTRY_NAME,
  type RegistryEntry,
} from "../../../../cli/talk/transport/registry.ts";
import {
  checkRegistryFolder,
  fileCall,
  liveView,
  readSecretFile,
  TalkPosixSystem,
  TalkTrustError,
} from "../../../../cli/talk/transport/trustPosix.ts";
import type { Attribution } from "./smokeScan.ts";
import { isObject, type Json, type JsonObject } from "./smokeTalkTurns.ts";

export const REGISTRY_TIMEOUT_MS = 10_000;
const POLL_MS = 100;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export interface Registration {
  readonly processId: number;
  readonly cwd: string;
  readonly sessionId?: string | undefined;
}

export interface Attributed {
  readonly label: string;
  readonly registration: Registration;
}

interface RegistryFile {
  readonly fileName: string;
  readonly text: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseJsonText(source: string): Json | undefined {
  try {
    const parsed: Json = JSON.parse(source);
    return parsed;
  } catch {
    return undefined;
  }
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function describeRegistration(registration: Registration): string {
  const session =
    registration.sessionId === undefined ? "" : ` and the session ${registration.sessionId}`;
  return `process ${registration.processId} with the folder ${registration.cwd}${session}`;
}

export function registrationJson(registration: Registration): JsonObject {
  const json: JsonObject = { processId: registration.processId, cwd: registration.cwd };
  if (registration.sessionId !== undefined) json["sessionId"] = registration.sessionId;
  return json;
}

function registrationOf(value: unknown): Registration | undefined {
  if (!isObject(value)) return undefined;
  const processId = value["processId"];
  const cwd = text(value["cwd"]);
  const sessionId = value["sessionId"];
  if (typeof processId !== "number" || !Number.isInteger(processId) || processId <= 0)
    return undefined;
  if (cwd === undefined || cwd === "") return undefined;
  if (sessionId !== undefined && typeof sessionId !== "string") return undefined;
  return { processId, cwd, sessionId };
}

const registryFiles = Effect.fn("registryFiles")(function* (folder: string) {
  const present = yield* checkRegistryFolder(folder).pipe(
    Effect.as(true),
    Effect.catchTag("TalkFolderMissingError", () => Effect.succeed(false)),
  );
  if (!present) return [];
  const names = yield* fileCall(folder, "readdir", () =>
    readdirSync(folder)
      .filter((name) => ENTRY_NAME.test(name))
      .sort(),
  );
  const files: RegistryFile[] = [];
  for (const fileName of names) {
    const path = join(folder, fileName);
    const named = liveView.lstat(path);
    if (named._tag === "Found" && named.stat.kind !== "file")
      return yield* new TalkTrustError({
        path,
        reason: `the entry name holds a ${named.stat.kind}, not a regular file`,
      });
    const bytes = yield* readSecretFile(path);
    if (Option.isNone(bytes)) continue;
    const decoded = yield* Effect.try({
      try: () => strictUtf8.decode(bytes.value),
      catch: () => new TalkTrustError({ path, reason: "the entry is not UTF-8" }),
    });
    files.push({ fileName, text: decoded });
  }
  return files;
});

const readRegistry = (folder: string) =>
  registryFiles(folder).pipe(
    Effect.mapError(
      (failure) =>
        `the talk registry folder ${folder} is unsafe or unreadable: ${describeFailure(failure)}`,
    ),
  );

const privateEntry = Effect.fn("privateEntry")(function* (
  folder: string,
  registration: Registration,
  realCwd: string,
) {
  const kind = endpointKindFor(process.platform);
  const entries: RegistryEntry[] = [];
  for (const file of yield* readRegistry(folder)) {
    const entry = yield* decodeEntry(file.text, file.fileName, folder, kind).pipe(
      Effect.mapError(
        (rejected) =>
          `the private registry folder ${folder} holds the entry ${file.fileName}, which talk peers reject: ${rejected.reason.replace(/\s*\n\s*/g, " ")}`,
      ),
    );
    entries.push(entry);
  }
  return entries.find(
    (entry) =>
      entry.processId === registration.processId &&
      realOrSame(entry.cwd) === realCwd &&
      (registration.sessionId === undefined || entry.sessionId === registration.sessionId),
  );
});

function entriesOfProcess(files: readonly RegistryFile[], registration: Registration): string[] {
  const realCwd = realOrSame(registration.cwd);
  return files
    .filter((file) => {
      const entry = parseJsonText(file.text);
      if (!isObject(entry) || entry["processId"] !== registration.processId) return false;
      const cwd = entry["cwd"];
      return typeof cwd === "string" && realOrSame(cwd) === realCwd;
    })
    .map((file) => file.fileName);
}

function leakProblem(
  defaultFolder: string,
  names: readonly string[],
  registration: Registration,
): string {
  return `the default talk registry folder ${defaultFolder} holds the entry ${names.join(", ")} of process ${registration.processId} with the folder ${registration.cwd}`;
}

export const attributionPollStep = Effect.fn("attributionPollStep")(function* (
  privateFolder: string,
  defaultFolder: string,
  registration: Registration,
) {
  const realCwd = realOrSame(registration.cwd);
  const found = yield* Effect.result(privateEntry(privateFolder, registration, realCwd));
  const leaked = yield* Effect.result(readRegistry(defaultFolder));
  const problems: string[] = [];
  if (Result.isFailure(leaked)) problems.push(leaked.failure);
  else {
    const names = entriesOfProcess(leaked.success, registration);
    if (names.length > 0) problems.push(leakProblem(defaultFolder, names, registration));
  }
  if (Result.isFailure(found)) problems.push(found.failure);
  if (problems.length > 0) {
    const failed: Attribution = { problem: problems.join("; "), instanceId: undefined };
    return failed;
  }
  if (Result.isSuccess(found) && found.success !== undefined) {
    const passed: Attribution = { problem: "", instanceId: found.success.instanceId };
    return passed;
  }
  return undefined;
});

const defaultAttributionPolls = Effect.fn("attributionPolls")(function* (
  privateFolder: string,
  defaultFolder: string,
  registration: Registration,
  stopAt: number,
) {
  for (;;) {
    if (Date.now() >= stopAt) return undefined;
    const hit = yield* attributionPollStep(privateFolder, defaultFolder, registration);
    if (hit !== undefined) return hit;
    yield* Effect.sleep(POLL_MS);
  }
});

const finalScanProblem = Effect.fn("finalScanProblem")(function* (
  defaultFolder: string,
  attributed: readonly Attributed[],
) {
  const files = yield* Effect.result(readRegistry(defaultFolder));
  if (Result.isFailure(files)) return files.failure;
  const reported = new Set<string>();
  return attributed
    .map(({ label, registration }) => {
      const names = entriesOfProcess(files.success, registration);
      const key = `${registration.processId} ${realOrSame(registration.cwd)}`;
      if (names.length === 0 || reported.has(key)) return "";
      reported.add(key);
      return `${label} before it ended: ${leakProblem(defaultFolder, names, registration)}`;
    })
    .filter(Boolean)
    .join("; ");
});

type AttributionPoller = (
  privateFolder: string,
  defaultFolder: string,
  registration: Registration,
  stopAt: number,
) => Effect.Effect<Attribution | undefined, never, TalkPosixSystem>;

function scanProgram(
  request: JsonObject,
  poller: AttributionPoller,
  maxTimeoutMs: number,
): Effect.Effect<JsonObject, never, TalkPosixSystem> | undefined {
  const defaultFolder = text(request["defaultFolder"]);
  const stopAt = request["stopAt"];
  if (defaultFolder === undefined || typeof stopAt !== "number" || !Number.isFinite(stopAt))
    return undefined;
  if (stopAt > Date.now() + maxTimeoutMs) return undefined;
  if (request["kind"] === "attribution") {
    const privateFolder = text(request["privateFolder"]);
    const registration = registrationOf(request["registration"]);
    if (privateFolder === undefined || registration === undefined) return undefined;
    return poller(privateFolder, defaultFolder, registration, stopAt).pipe(
      Effect.map((attribution): JsonObject =>
        attribution === undefined
          ? { kind: "attribution", status: "none" }
          : {
              kind: "attribution",
              status: "done",
              problem: attribution.problem,
              instanceId: attribution.instanceId ?? null,
            },
      ),
    );
  }
  const items = request["attributed"];
  if (request["kind"] !== "final" || !Array.isArray(items) || items.length === 0) return undefined;
  const attributed: Attributed[] = [];
  for (const item of items) {
    const label = isObject(item) ? text(item["label"]) : undefined;
    const registration = isObject(item) ? registrationOf(item["registration"]) : undefined;
    if (label === undefined || registration === undefined) return undefined;
    attributed.push({ label, registration });
  }
  return finalScanProblem(defaultFolder, attributed).pipe(
    Effect.map((problem): JsonObject => ({ kind: "final", status: "done", problem })),
  );
}

export async function runScanChild(
  source: string,
  options?: {
    readonly attributionPolls?: AttributionPoller;
    readonly maxTimeoutMs?: number;
  },
): Promise<number> {
  const request = parseJsonText(source);
  if (!isObject(request)) return 2;
  const program = scanProgram(
    request,
    options?.attributionPolls ?? defaultAttributionPolls,
    options?.maxTimeoutMs ?? REGISTRY_TIMEOUT_MS,
  );
  if (program === undefined) return 2;
  const result = await Effect.runPromise(
    program.pipe(Effect.provide(TalkPosixSystem.layer), Effect.result),
  );
  const answer: JsonObject = Result.isSuccess(result)
    ? result.success
    : {
        kind: request["kind"] ?? null,
        status: "done",
        problem: `the talk registry folders could not be read: ${describeFailure(result.failure)}`,
        instanceId: null,
      };
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  return 0;
}

if (import.meta.main) {
  process.exit(await runScanChild(process.argv[2] ?? ""));
}
