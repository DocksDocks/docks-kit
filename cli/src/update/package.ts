import { Console, Effect } from "effect";

import { bail } from "../bail";
import { bunExecutable, captureBun } from "./bunSnapshot";
import { loadOsModule, loadPostUpdateModules } from "./loaders";
import {
  joinSlash,
  packageBinEntry,
  packageManagerForHome,
  packageUpdateResult,
  readPackageVersion,
  resolveGlobalPackageHome,
  samePackageHome,
  type PackageRootCapture,
} from "./packageManager";
import {
  activeTargetHasFullSync,
  bunRecovery,
  chainSync,
  failBail,
  movedSyncAdvice,
  phaseFailure,
  printPluginOnlySteps,
  runChild,
  updateRetry,
  type PackagePhase,
  type SyncPhase,
} from "./phase";

const capturePackageRoot = (command: string, args: ReadonlyArray<string>, phase: PackagePhase) =>
  runChild(command, args, { writer: false }, phase).pipe(
    Effect.map((res): PackageRootCapture => ({
      status: res.exitCode,
      stdout: res.stdout,
      ...(res.error === undefined ? {} : { error: res.error }),
    })),
  );

export const updatePackage = (home: string, skipSync: boolean) =>
  Effect.gen(function* () {
    const { hostOs } = yield* Effect.promise(loadOsModule);
    const host = hostOs();
    const manager = packageManagerForHome(home, process.env, host);
    const beforeVersion = readPackageVersion(home);

    const updateArgs =
      manager === "bun"
        ? ["add", "-g", "--no-cache", "docks-kit@latest"]
        : ["install", "-g", "--prefer-online", "docks-kit@latest"];
    const currentEntry = () => {
      const bin = packageBinEntry(home);
      return bin.ok ? bin.entry : undefined;
    };
    const snapshot = manager === "npm" && skipSync ? undefined : yield* captureBun(currentEntry);
    const retry = updateRetry(skipSync);
    const managerExecutable = (phase: PackagePhase) =>
      manager === "npm" || snapshot === "script"
        ? Effect.succeed(manager)
        : bunExecutable(snapshot, phase.kind === "root" ? currentEntry() : undefined, phase);
    const add: PackagePhase = { kind: "add", retry };
    const executable = yield* managerExecutable(add);
    yield* Effect.promise(loadPostUpdateModules);
    const res = yield* runChild(executable, updateArgs, { stdio: "inherit" }, add);
    if (res.error !== undefined || res.exitCode !== 0) {
      const failure = `global package update failed (${manager} ${updateArgs.join(" ")})`;
      if (res.error === undefined) return yield* failBail(failure, 1);
      const reason =
        manager === "bun" && snapshot !== "script"
          ? `could not start bun add at ${executable}: ${res.error.message} - ${bunRecovery(host)}`
          : `${failure}: ${res.error.message} - check the ${manager} installation and PATH`;
      return yield* phaseFailure(add, reason);
    }

    const root: PackagePhase = { kind: "root", retry };
    const updated = yield* resolveGlobalPackageHome(manager, (_command, args) =>
      Effect.flatMap(managerExecutable(root), (command) => capturePackageRoot(command, args, root)),
    );
    if (!updated.ok) {
      return yield* phaseFailure(
        root,
        `${updated.diagnostic} - check the ${manager} installation and PATH`,
      );
    }
    const afterVersion = readPackageVersion(updated.home);
    if (afterVersion === "") {
      return yield* failBail(
        `global package update completed, but ${joinSlash(updated.home, "package.json")} has no readable version`,
        1,
      );
    }
    const sameRoot = samePackageHome(home, updated.home, host);
    const newHome = sameRoot ? undefined : updated.home;
    const result = packageUpdateResult(beforeVersion, afterVersion, sameRoot);
    if (result.message !== "") yield* Console.log(result.message);
    if (!(yield* activeTargetHasFullSync)) return yield* printPluginOnlySteps(newHome);
    if (skipSync) {
      const advice = newHome === undefined ? "Run: docks-kit sync" : movedSyncAdvice(newHome);
      return yield* Console.log(result.alreadyCurrent ? advice : `Kit updated. ${advice}`);
    }
    const bin = packageBinEntry(updated.home);
    if (!bin.ok) return yield* failBail(bin.diagnostic, 1);
    const sync: SyncPhase = { kind: "sync", newHome };
    if (newHome !== undefined && snapshot !== "script") {
      const retained = currentEntry();
      if (retained !== undefined) yield* bunExecutable(snapshot, retained, sync);
    }
    const bun = yield* bunExecutable(snapshot, bin.entry, sync);
    yield* Console.log(
      result.alreadyCurrent
        ? "Syncing to deliver plugin and config updates..."
        : "Kit updated - running sync with the new version...",
    );
    return yield* chainSync(bun, bin.entry, sync);
  }).pipe(Effect.catchTag("BailExit", ({ message, code }) => bail(message, code)));
