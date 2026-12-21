import { Command, Flag } from "effect/cli";
import { Console, Effect } from "effect";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import { bail } from "../engine";
import { isKitCheckout, kitHome } from "../kitHome";
import {
  DEPENDENCIES,
  hostProbeExecutor,
  resolvePath,
  VERSION_PROBE_LIMIT_MS,
} from "../engine-native/deps";
import {
  HostProcess,
  p,
  resolveForSpawn,
  SPAWN_SYNC_MAX_OUTPUT,
  type ProcessOptions,
} from "../engine-native/exec";
import { engineHome } from "../engine-native/home";
import { hasOmpFullSync } from "../engine-native/ompFullSync";
import { KIT_PLUGIN_NAME } from "../engine-native/ompKitPlugin";
import { ompPaths } from "../engine-native/ompPaths";
import { hostOs, type HostOs } from "../engine-native/os";

const noSync = Flag.Boolean("no-sync").pipe(
  Flag.withDescription("Update the kit only; skip the chained flag-less sync"),
  Flag.withDefault(false),
);

type UpdateRetry = "docks-kit update" | "docks-kit update --no-sync";

interface PackagePhase {
  readonly kind: "add" | "root";
  readonly retry: UpdateRetry;
}

interface SyncPhase {
  readonly kind: "sync";
  readonly newHome?: string | undefined;
}

type UpdatePhase =
  | PackagePhase
  | SyncPhase
  | { readonly kind: "install"; readonly home: string; readonly skipSync: boolean };

const runChild = (
  command: string,
  args: ReadonlyArray<string>,
  options: ProcessOptions,
  phase: UpdatePhase | "git",
) =>
  Effect.gen(function* () {
    const hostProcess = yield* HostProcess;
    return yield* hostProcess
      .run(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
        exactExecutable: isAbsolute(command),
        group: "shared",
        maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
      })
      .pipe(
        Effect.catchTag("HostArgumentRefused", (refused) => {
          if (phase === "git") return bail(refused.message, 2);
          const fix =
            phase.kind === "install" || phase.kind === "sync"
              ? bunRecovery()
              : "fix the package manager command";
          return phaseFailure(phase, `${refused.message} To continue, ${fix}`, 2);
        }),
      );
  });

const git = (home: string, args: Array<string>, writer = false) =>
  runChild("git", ["-C", home, ...args], { writer }, "git").pipe(
    Effect.map((res) => ({
      ok: res.error === undefined && res.exitCode === 0,
      out: `${res.stdout}${res.stderr}`.trim(),
    })),
  );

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

const captureBun = Effect.fnUntraced(function* (originalEntry: () => string | undefined) {
  if (typeof Bun === "undefined" || !Bun.isStandaloneExecutable) return "script" as const;
  const hostProcess = yield* HostProcess;
  const candidate = yield* resolvePath(DEPENDENCIES.bun, {
    ...hostProbeExecutor(hostProcess),
    which: resolveForSpawn,
  });
  const path = process.platform === "win32" ? windowsBunPath(candidate, process.cwd()) : candidate;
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

const activeTargetHasFullSync = () =>
  ompPaths({ home: engineHome(), env: process.env, platform: process.platform }).pipe(
    Effect.flatMap(hasOmpFullSync),
  );

const bunRecovery = (): string => {
  const advice = "put the absolute directory of a separate Bun executable first on PATH";
  return hostOs().id === "windows"
    ? `${advice} (run the updater from a different directory)`
    : advice;
};
const UNRESOLVED_ROOT =
  "global package update completed, but the updated package root could not be resolved";

const updateRetry = (skipSync: boolean): UpdateRetry =>
  skipSync ? "docks-kit update --no-sync" : "docks-kit update";

const movedSyncAdvice = (home: string) =>
  `Set DOCKS_KIT_HOME to ${home}. Put this package's docks-kit launcher first on PATH. Run: docks-kit sync`;

const phaseFailure = Effect.fnUntraced(function* (phase: UpdatePhase, reason: string, status = 1) {
  if (phase.kind === "install") {
    const sync = !phase.skipSync && (yield* activeTargetHasFullSync()) ? " and docks-kit sync" : "";
    const recovery = `then run 'bun install --frozen-lockfile' in ${phase.home}${sync}`;
    return yield* bail(`dependencies changed but ${reason}, ${recovery}`, status);
  }
  if (phase.kind === "sync") {
    const recovery =
      phase.newHome === undefined
        ? ", then run 'docks-kit sync'"
        : `. ${movedSyncAdvice(phase.newHome)}`;
    return yield* bail(`${reason}${recovery}`, status);
  }
  const prefix = phase.kind === "root" ? `${UNRESOLVED_ROOT}: ` : "";
  return yield* bail(`${prefix}${reason}, then run '${phase.retry}'`, status);
});

const bunExecutable = Effect.fnUntraced(function* (
  snapshot: BunSnapshot,
  entry: string | undefined,
  phase: UpdatePhase,
) {
  if (snapshot === "script") return process.execPath;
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
    } else if (target === undefined && phase.kind !== "install") {
      return yield* phaseFailure(
        phase,
        `Cannot read the docks-kit entry ${entry}. Restore the file`,
      );
    } else {
      return snapshot.path;
    }
  }

  return yield* phaseFailure(phase, `${reason} - ${bunRecovery()}`);
});

const chainSync = Effect.fnUntraced(function* (bun: string, entry: string, phase: SyncPhase) {
  const { newHome } = phase;
  const res = yield* runChild(
    bun,
    [entry, "sync"],
    {
      stdio: "inherit",
      ...(newHome === undefined ? {} : { env: { ...process.env, DOCKS_KIT_HOME: newHome } }),
    },
    phase,
  );
  if (res.error !== undefined) {
    return yield* phaseFailure(
      phase,
      `could not start sync with Bun at ${bun}: ${res.error.message} - ${bunRecovery()}`,
    );
  }
  if (res.exitCode !== 0) return yield* Effect.sync(() => process.exit(res.exitCode ?? 1));
  return undefined;
});

const printPluginOnlySteps = (newHome?: string) =>
  Console.log(
    [
      "Sync did not run: the active omp target has no full-sync record.",
      `To update the omp plugin only, run: omp plugin upgrade ${KIT_PLUGIN_NAME}`,
      newHome === undefined
        ? "To install the full kit with its omp config, run: docks-kit sync"
        : `To install the full kit with its omp config: ${movedSyncAdvice(newHome)}`,
    ].join("\n"),
  );

type PackageBinEntry =
  | { readonly ok: true; readonly entry: string }
  | { readonly ok: false; readonly diagnostic: string };

const readPackageManifest = (manifestPath: string): unknown => {
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return undefined;
  }
};

const packageBinEntry = (home: string): PackageBinEntry => {
  const manifestPath = join(home, "package.json");
  const doc = readPackageManifest(manifestPath);
  const bin = doc !== null && typeof doc === "object" && "bin" in doc ? doc.bin : undefined;
  const named =
    typeof bin === "string"
      ? bin
      : bin !== null && typeof bin === "object" && "docks-kit" in bin
        ? bin["docks-kit"]
        : undefined;
  if (typeof named !== "string" || named === "") {
    return {
      ok: false,
      diagnostic: `global package update completed, but ${manifestPath} names no docks-kit bin`,
    };
  }
  const entry = join(home, named);
  return existsSync(entry)
    ? { ok: true, entry }
    : {
        ok: false,
        diagnostic: `global package update completed, but the docks-kit bin ${entry} named by ${manifestPath} does not exist`,
      };
};

const readPackageVersion = (home: string): string => {
  const doc = readPackageManifest(p(home, "package.json"));
  if (doc === null || typeof doc !== "object" || !("version" in doc)) return "";
  return typeof doc.version === "string" ? doc.version : "";
};

export type PackageManager = "bun" | "npm";

interface PackageRootCapture {
  readonly status: number | null;
  readonly stdout: string;
  readonly error?: Error;
}

type CapturePackageRoot<E, R> = (
  command: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<PackageRootCapture, E, R>;

const capturePackageRoot = (command: string, args: ReadonlyArray<string>, phase: PackagePhase) =>
  runChild(command, args, { writer: false }, phase).pipe(
    Effect.map((res): PackageRootCapture => ({
      status: res.exitCode,
      stdout: res.stdout,
      ...(res.error === undefined ? {} : { error: res.error }),
    })),
  );

const hostPathKey = (value: string, host: HostOs): string =>
  host.id === "windows"
    ? value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
    : value.replace(/\/+$/, "");

export const samePackageHome = (a: string, b: string, host: HostOs = hostOs()): boolean =>
  hostPathKey(a, host) === hostPathKey(b, host);

export const packageManagerForHome = (
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
  host: HostOs = hostOs(),
): PackageManager => {
  const normalizedHome = hostPathKey(home, host);
  const underEnvironmentRoot = (name: "BUN_INSTALL_GLOBAL_DIR" | "BUN_INSTALL"): boolean => {
    const root = environment[name]?.trim();
    if (root === undefined || root === "") return false;
    const normalizedRoot = hostPathKey(root, host) || "/";
    const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
    return normalizedHome === normalizedRoot || normalizedHome.startsWith(prefix);
  };
  return normalizedHome.includes("/.bun/") ||
    underEnvironmentRoot("BUN_INSTALL_GLOBAL_DIR") ||
    underEnvironmentRoot("BUN_INSTALL")
    ? "bun"
    : "npm";
};

export type GlobalPackageHome =
  | { readonly ok: true; readonly home: string }
  | { readonly ok: false; readonly diagnostic: string };

export const resolveGlobalPackageHome = Effect.fnUntraced(function* <E, R>(
  manager: PackageManager,
  capture: CapturePackageRoot<E, R>,
): Effect.fn.Return<GlobalPackageHome, E, R> {
  const commandArgs = manager === "bun" ? ["pm", "-g", "ls"] : ["root", "-g"];
  const result = yield* capture(manager, commandArgs);
  if (result.error !== undefined || result.status !== 0) {
    const detail =
      result.error !== undefined
        ? result.error.message
        : `exit ${result.status ?? "without status"}`;
    return {
      ok: false,
      diagnostic: `${manager} ${commandArgs.join(" ")} failed: ${detail}`,
    };
  }

  if (manager === "npm") {
    const root = result.stdout.trim();
    return root === ""
      ? { ok: false, diagnostic: "npm root -g failed: empty output" }
      : { ok: true, home: p(root, "docks-kit") };
  }

  const globalHeader = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => / node_modules(?: \(.*\))?$/.test(line));
  const globalDir =
    globalHeader === undefined
      ? undefined
      : /^(.*) node_modules(?: \(.*\))?$/.exec(globalHeader)?.[1];
  return globalDir === undefined || globalDir === ""
    ? { ok: false, diagnostic: "bun pm -g ls did not report its global package root" }
    : { ok: true, home: p(globalDir, "node_modules", "docks-kit") };
});

export const packageUpdateResult = (
  before: string,
  after: string,
  samePackageRoot = true,
): { alreadyCurrent: boolean; message: string } => {
  if (before === "" || after === "") return { alreadyCurrent: false, message: "" };
  if (!samePackageRoot) {
    return {
      alreadyCurrent: false,
      message: `Installed ${after} in the selected global package root.`,
    };
  }
  if (before === after) {
    return { alreadyCurrent: true, message: `Already at the latest version (${after}).` };
  }
  return { alreadyCurrent: false, message: `Updated ${before} -> ${after}.` };
};

export const updateCheckout = (home: string, skipSync: boolean) =>
  Effect.gen(function* () {
    const version = yield* runChild(
      "git",
      ["--version"],
      {
        stdio: "ignore",
        timeoutMs: VERSION_PROBE_LIMIT_MS,
        writer: false,
      },
      "git",
    );
    if (version.timedOut === true) {
      return yield* bail("git --version timed out - cannot update the kit checkout");
    }
    if (version.exitCode !== 0) {
      return yield* bail("git not found - cannot update the kit checkout");
    }

    const dirty = yield* git(home, ["--no-optional-locks", "status", "--porcelain"]);
    if (!dirty.ok) return yield* bail(`git status failed in ${home}: ${dirty.out}`);
    if (dirty.out !== "") {
      return yield* bail(
        `kit checkout ${home} has local changes - commit or stash them, then re-run ${updateRetry(skipSync)}`,
      );
    }
    const upstream = yield* git(home, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{u}",
    ]);
    if (!upstream.ok) {
      return yield* bail(
        "current branch has no upstream - set one (git branch --set-upstream-to) or update manually",
      );
    }
    const before = (yield* git(home, ["rev-parse", "HEAD"])).out;
    const entry = join(home, "cli", "src", "main.ts");
    const snapshot = yield* captureBun(() => entry);
    const pull = yield* git(home, ["pull", "--ff-only"], true);
    if (!pull.ok) return yield* bail(`git pull --ff-only failed (diverged history?):\n${pull.out}`);
    const after = (yield* git(home, ["rev-parse", "HEAD"])).out;

    const changed = before !== after;
    if (changed) {
      const count = (yield* git(home, ["rev-list", "--count", `${before}..${after}`])).out;
      yield* Console.log(
        `Updated ${before.slice(0, 7)}..${after.slice(0, 7)} (${count} commit(s) from ${upstream.out}).`,
      );

      const touched = (yield* git(home, ["diff", "--name-only", before, after])).out.split("\n");
      if (touched.includes("bun.lock") || touched.includes("package.json")) {
        const install: UpdatePhase = { kind: "install", home, skipSync };
        const bun = yield* bunExecutable(snapshot, entry, install);
        const res = yield* runChild(
          bun,
          ["install", "--frozen-lockfile"],
          {
            cwd: home,
            stdio: "inherit",
          },
          install,
        );
        if (res.error !== undefined || res.exitCode !== 0) {
          const detail = res.error === undefined ? "" : `: ${res.error.message}`;
          return yield* phaseFailure(
            install,
            `'bun install --frozen-lockfile' failed${detail} - fix the error`,
          );
        }
      }
    } else {
      yield* Console.log(
        `Already at the latest version (${after.slice(0, 7)}, upstream ${upstream.out}).`,
      );
    }

    if (!(yield* activeTargetHasFullSync())) return yield* printPluginOnlySteps();
    if (skipSync)
      return yield* Console.log(
        changed ? "Kit updated. Run: docks-kit sync" : "Run: docks-kit sync",
      );
    const sync: SyncPhase = { kind: "sync" };
    const bun = yield* bunExecutable(snapshot, entry, sync);
    yield* Console.log(
      changed
        ? "Kit updated - running sync with the new version..."
        : "Syncing to deliver plugin and config updates...",
    );

    return yield* chainSync(bun, entry, sync);
  });

export const updatePackage = (home: string, skipSync: boolean) =>
  Effect.gen(function* () {
    const manager = packageManagerForHome(home);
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
    const res = yield* runChild(executable, updateArgs, { stdio: "inherit" }, add);
    if (res.error !== undefined || res.exitCode !== 0) {
      const failure = `global package update failed (${manager} ${updateArgs.join(" ")})`;
      if (res.error === undefined) return yield* bail(failure, 1);
      const reason =
        manager === "bun" && snapshot !== "script"
          ? `could not start bun add at ${executable}: ${res.error.message} - ${bunRecovery()}`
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
      return yield* bail(
        `global package update completed, but ${p(updated.home, "package.json")} has no readable version`,
        1,
      );
    }
    const sameRoot = samePackageHome(home, updated.home);
    const newHome = sameRoot ? undefined : updated.home;
    const result = packageUpdateResult(beforeVersion, afterVersion, sameRoot);
    if (result.message !== "") yield* Console.log(result.message);
    if (!(yield* activeTargetHasFullSync())) return yield* printPluginOnlySteps(newHome);
    if (skipSync) {
      const advice = newHome === undefined ? "Run: docks-kit sync" : movedSyncAdvice(newHome);
      return yield* Console.log(result.alreadyCurrent ? advice : `Kit updated. ${advice}`);
    }
    const bin = packageBinEntry(updated.home);
    if (!bin.ok) return yield* bail(bin.diagnostic, 1);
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
  });

export const updateCommand = Command.make("update", { noSync }, (config) =>
  Effect.gen(function* () {
    const home = yield* kitHome().pipe(
      Effect.catchTag("KitHomeInvalid", (invalid) =>
        Effect.die(new Error(invalid.message, { cause: invalid.cause })),
      ),
    );
    if (yield* isKitCheckout(home)) {
      return yield* updateCheckout(home, config.noSync);
    }
    if (home.includes("node_modules")) {
      return yield* updatePackage(home, config.noSync);
    }
    return yield* bail(
      `kit home ${home} is neither a git checkout nor a global package install - reinstall the kit as a git checkout or with 'bun add -g docks-kit'`,
    );
  }),
).pipe(
  Command.withDescription(
    "Self-update the kit: autodetects the install (git checkout -> ff-only pull; bun/npm global -> @latest). With a full-sync record for the active omp target, it chains a flag-less sync (--no-sync to skip). Otherwise it prints the plugin-only upgrade and full-sync commands.",
  ),
);
