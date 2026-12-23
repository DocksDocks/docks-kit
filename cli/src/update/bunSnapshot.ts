import { Effect } from "effect";
import { statSync } from "node:fs";
import { win32 } from "node:path";

import { loadDepsModule, loadExecModule, loadOsModule, loadWhichModule } from "./loaders";
import { bunRecovery, phaseFailure, type UpdatePhase } from "./phase";

const fileIdentity = (path: string) => {
  try {
    const file = statSync(path, { bigint: true });
    return file.isFile() ? file : undefined;
  } catch {
    return undefined;
  }
};

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

const sameFile = (file: FileIdentity, other: FileIdentity | undefined): boolean =>
  other !== undefined && file.dev === other.dev && file.ino === other.ino;

interface NativeBun extends FileIdentity {
  readonly path: string;
  readonly imagePath: string;
  readonly size: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
}

type BunSnapshot = "script" | "self" | { readonly alias: string } | NativeBun | undefined;

export const windowsBunPath = (candidate: string, cwd: string): string =>
  win32.isAbsolute(candidate) ? win32.resolve(cwd, candidate) : "";

export const captureBun = Effect.fnUntraced(function* (originalEntry: () => string | undefined) {
  if (typeof Bun === "undefined" || !Bun.isStandaloneExecutable) return "script" as const;
  const [
    { DEPENDENCIES, hostProbeExecutor, resolvePath },
    { HostProcess },
    { rawPlatform },
    { resolveForSpawn },
  ] = yield* Effect.promise(() =>
    Promise.all([loadDepsModule(), loadExecModule(), loadOsModule(), loadWhichModule()]),
  );
  const hostProcess = yield* HostProcess;
  const candidate = yield* resolvePath(DEPENDENCIES.bun, {
    ...hostProbeExecutor(hostProcess),
    which: resolveForSpawn,
  });
  const path = rawPlatform() === "win32" ? windowsBunPath(candidate, process.cwd()) : candidate;
  if (path === "") return undefined;
  const imagePath = process.execPath;
  const cli = fileIdentity(imagePath);
  const bun = fileIdentity(path);
  if (cli === undefined || bun === undefined) return undefined;
  if (sameFile(cli, bun)) return "self" as const;
  const entry = originalEntry();
  if (entry !== undefined && sameFile(bun, fileIdentity(entry))) return { alias: entry };
  const { dev, ino, size, ctimeNs, mtimeNs } = bun;
  return { path, imagePath, dev, ino, size, ctimeNs, mtimeNs };
});

const bunUnchanged = (snapshot: NativeBun): boolean => {
  const current = fileIdentity(snapshot.path);
  return (
    current !== undefined &&
    sameFile(snapshot, current) &&
    current.size === snapshot.size &&
    current.ctimeNs === snapshot.ctimeNs &&
    current.mtimeNs === snapshot.mtimeNs
  );
};

export const bunExecutable = Effect.fnUntraced(function* (
  snapshot: BunSnapshot,
  entry: string | undefined,
  phase: UpdatePhase,
) {
  if (snapshot === "script") return process.execPath;
  const { hostOs } = yield* Effect.promise(loadOsModule);
  let reason: string;
  if (snapshot === undefined) {
    reason = "Bun not found";
  } else if (typeof snapshot === "object" && "alias" in snapshot) {
    reason = `Bun resolved to the docks-kit entry ${snapshot.alias}`;
  } else if (snapshot === "self" || sameFile(snapshot, fileIdentity(snapshot.imagePath))) {
    reason = "Bun resolved to docks-kit";
  } else if (!bunUnchanged(snapshot)) {
    reason = "Bun changed during the update";
  } else if (entry === undefined) {
    return snapshot.path;
  } else {
    const target = fileIdentity(entry);
    if (sameFile(snapshot, target)) {
      reason = `Bun resolved to the docks-kit entry ${entry}`;
    } else if (target === undefined && phase.kind !== "install" && phase.kind !== "pre-install") {
      return yield* phaseFailure(
        phase,
        `Cannot read the docks-kit entry ${entry}. Restore the file`,
      );
    } else {
      return snapshot.path;
    }
  }

  return yield* phaseFailure(phase, `${reason} - ${bunRecovery(hostOs())}`);
});
