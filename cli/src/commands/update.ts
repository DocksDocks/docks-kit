import { Command, Flag } from "effect/cli";
import { Console, Effect } from "effect";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bail } from "../engine";
import { kitHome } from "../kitHome";
import { HostProcess, p, SPAWN_SYNC_MAX_OUTPUT, type ProcessOptions } from "../engine-native/exec";
import { hostOs, type HostOs } from "../engine-native/os";

const noSync = Flag.Boolean("no-sync").pipe(
  Flag.withDescription("Update the kit only; skip the chained flag-less sync"),
  Flag.withDefault(false),
);

/**
 * One child of an update. It keeps the group, the session, and the terminal
 * of the CLI (`"shared"`), so `git pull` can still prompt for credentials, and
 * an interrupt sends it `SIGTERM` and waits for its exit, as `spawnSync` did.
 * Each captured pipe has the `spawnSync` budget. A value that this host
 * cannot encode prints the encoder's text and exits 2. Tests provide a
 * recording `HostProcess` layer to observe the children.
 */
const runChild = (command: string, args: ReadonlyArray<string>, options: ProcessOptions = {}) =>
  Effect.gen(function* () {
    const hostProcess = yield* HostProcess;
    return yield* hostProcess
      .run(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
        group: "shared",
        maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
      })
      .pipe(Effect.catchTag("HostArgumentRefused", (refused) => bail(refused.message, 2)));
  });

/** `git -C <home> <args>`; only `git pull` writes, the other calls only read. */
const git = (home: string, args: Array<string>, writer = false) =>
  runChild("git", ["-C", home, ...args], { writer }).pipe(
    Effect.map((res) => ({
      ok: res.error === undefined && res.exitCode === 0,
      out: `${res.stdout}${res.stderr}`.trim(),
    })),
  );

/** Spawn the freshly-updated code — the running process still has the old
 * version loaded, so the chained sync must be a new process. */
const chainSync = (args: Array<string>) =>
  runChild(process.execPath, args, { stdio: "inherit" }).pipe(
    Effect.flatMap((res) =>
      res.error !== undefined || res.exitCode !== 0
        ? Effect.sync(() => process.exit(res.exitCode ?? 1))
        : Effect.void,
    ),
  );

type PackageBinEntry =
  | { readonly ok: true; readonly entry: string }
  | { readonly ok: false; readonly diagnostic: string };

/** The file that the installed package's `bin` names. The chained sync runs
 * it, not a fixed path, because `@latest` can be a release that predates the
 * bundle and still names `cli/src/main.ts`. The host's `join` builds the
 * spawned path, so a Windows home gets one separator style. */
const packageBinEntry = (home: string): PackageBinEntry => {
  const manifestPath = join(home, "package.json");
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    doc = undefined;
  }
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
  try {
    const doc: unknown = JSON.parse(readFileSync(p(home, "package.json"), "utf8"));
    if (doc === null || typeof doc !== "object" || !("version" in doc)) return "";
    return typeof doc.version === "string" ? doc.version : "";
  } catch {
    return "";
  }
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

const capturePackageRoot = (command: string, args: ReadonlyArray<string>) =>
  runChild(command, args, { writer: false }).pipe(
    Effect.map((res): PackageRootCapture => ({
      status: res.exitCode,
      stdout: res.stdout,
      ...(res.error === undefined ? {} : { error: res.error }),
    })),
  );

/**
 * The comparison key of a host path. Windows reports paths with backslashes
 * and compares them without case sensitivity. On POSIX, a backslash remains a
 * legal filename character, not a separator.
 */
const hostPathKey = (value: string, host: HostOs): string =>
  host.id === "windows"
    ? value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
    : value.replace(/\/+$/, "");

/** Whether two package homes name the same directory on this host. */
export const samePackageHome = (a: string, b: string, host: HostOs = hostOs()): boolean =>
  hostPathKey(a, host) === hostPathKey(b, host);

/** A Bun global home is `<root>/.bun/install/global/node_modules/<pkg>`. */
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
    const version = yield* runChild("git", ["--version"], { stdio: "ignore", writer: false });
    if (version.exitCode !== 0) {
      return yield* bail("git not found - cannot update the kit checkout");
    }
    // `--no-optional-locks`: the check writes no index, as the tidy git calls.
    const dirty = yield* git(home, ["--no-optional-locks", "status", "--porcelain"]);
    if (!dirty.ok) return yield* bail(`git status failed in ${home}: ${dirty.out}`);
    if (dirty.out !== "") {
      return yield* bail(
        `kit checkout ${home} has local changes - commit or stash them, then re-run docks-kit update`,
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
    const pull = yield* git(home, ["pull", "--ff-only"], true);
    if (!pull.ok) return yield* bail(`git pull --ff-only failed (diverged history?):\n${pull.out}`);
    const after = (yield* git(home, ["rev-parse", "HEAD"])).out;

    // A current kit still syncs: the sync repairs drift of the deployed files
    // and of the kit plugin link.
    const changed = before !== after;
    if (changed) {
      const count = (yield* git(home, ["rev-list", "--count", `${before}..${after}`])).out;
      yield* Console.log(
        `Updated ${before.slice(0, 7)}..${after.slice(0, 7)} (${count} commit(s) from ${upstream.out}).`,
      );

      const touched = (yield* git(home, ["diff", "--name-only", before, after])).out.split("\n");
      if (touched.includes("bun.lock") || touched.includes("package.json")) {
        // The launchers' install and stamp: the stamp records the lockfile that the install read, so the next
        // launch does not install it again. A lockfile that changed or went away during the install stops the
        // update before the sync, as in the launchers: the installed dependencies may not match it.
        const lockFile = join(home, "bun.lock");
        const snapshot = existsSync(lockFile) ? readFileSync(lockFile) : undefined;
        // The launcher may run a Bun that is not on PATH, so reuse the running one.
        const res = yield* runChild(process.execPath, ["install", "--frozen-lockfile"], {
          cwd: home,
          stdio: "inherit",
        });
        if (res.error !== undefined || res.exitCode !== 0) {
          return yield* bail(
            `dependencies changed but 'bun install --frozen-lockfile' failed - fix the error, then run 'bun install --frozen-lockfile' in ${home} and docks-kit sync`,
            1,
          );
        }
        if (snapshot !== undefined) {
          if (!existsSync(lockFile) || !snapshot.equals(readFileSync(lockFile))) {
            return yield* bail(
              "bun.lock changed during the install; run docks-kit again to install it.",
              1,
            );
          }
          writeFileSync(join(home, "node_modules", ".docks-kit-bun.lock"), snapshot);
        }
      }
    } else {
      yield* Console.log(
        `Already at the latest version (${after.slice(0, 7)}, upstream ${upstream.out}).`,
      );
    }

    if (skipSync)
      return yield* Console.log(
        changed ? "Kit updated. Run: docks-kit sync" : "Run: docks-kit sync",
      );
    yield* Console.log(
      changed
        ? "Kit updated - running sync with the new version..."
        : "Syncing to deliver plugin and config updates...",
    );
    // The source, also when the checkout holds a stale ignored bundle.
    return yield* chainSync([join(home, "cli", "src", "main.ts"), "sync"]);
  });

export const updatePackage = (home: string, skipSync: boolean) =>
  Effect.gen(function* () {
    const manager = packageManagerForHome(home);
    const beforeVersion = readPackageVersion(home);
    // A package cache written before a release resolves @latest to the older
    // version, so both managers fetch the registry metadata again.
    const updateArgs =
      manager === "bun"
        ? ["add", "-g", "--no-cache", "docks-kit@latest"]
        : ["install", "-g", "--prefer-online", "docks-kit@latest"];
    const res = yield* runChild(manager, updateArgs, { stdio: "inherit" });
    if (res.error !== undefined || res.exitCode !== 0) {
      return yield* bail(`global package update failed (${manager} ${updateArgs.join(" ")})`, 1);
    }

    const updated = yield* resolveGlobalPackageHome(manager, capturePackageRoot);
    if (!updated.ok) {
      return yield* bail(
        `global package update completed, but the updated package root could not be resolved: ${updated.diagnostic}`,
        1,
      );
    }
    const afterVersion = readPackageVersion(updated.home);
    if (afterVersion === "") {
      return yield* bail(
        `global package update completed, but ${p(updated.home, "package.json")} has no readable version`,
        1,
      );
    }
    const result = packageUpdateResult(
      beforeVersion,
      afterVersion,
      samePackageHome(home, updated.home),
    );
    if (result.message !== "") yield* Console.log(result.message);
    if (skipSync)
      return yield* Console.log(
        result.alreadyCurrent ? "Run: docks-kit sync" : "Kit updated. Run: docks-kit sync",
      );
    const bin = packageBinEntry(updated.home);
    if (!bin.ok) return yield* bail(bin.diagnostic, 1);
    yield* Console.log(
      result.alreadyCurrent
        ? "Syncing to deliver plugin and config updates..."
        : "Kit updated - running sync with the new version...",
    );
    return yield* chainSync([bin.entry, "sync"]);
  });

export const updateCommand = Command.make("update", { noSync }, (config) =>
  Effect.gen(function* () {
    // A refused kit home ends the command with its diagnostic, as the thrown error did.
    const home = yield* kitHome().pipe(
      Effect.catchTag("KitHomeInvalid", (invalid) =>
        Effect.die(new Error(invalid.message, { cause: invalid.cause })),
      ),
    );
    if (existsSync(p(home, ".git"))) {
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
    "Self-update the kit: autodetects the install (git checkout -> ff-only pull; bun/npm global -> @latest), then chains a flag-less sync that also refreshes plugins, even when the kit was already current (--no-sync to skip).",
  ),
);
