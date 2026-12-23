import { Console, Effect } from "effect";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { bail } from "../bail";
import { bunExecutable, captureBun } from "./bunSnapshot";
import { loadDepsModule, loadPostUpdateModules } from "./loaders";
import { readLockSnapshot, removeInstallStamp, writeInstallStamp } from "./lockStamp";
import {
  activeTargetHasFullSync,
  chainSync,
  failBail,
  phaseFailure,
  printPluginOnlySteps,
  runChild,
  runHostProcess,
  updateRetry,
  type PreInstallPhase,
  type SyncPhase,
  type UpdatePhase,
} from "./phase";

const git = (home: string, args: Array<string>, writer = false) =>
  runChild("git", ["-C", home, ...args], { writer }, "git").pipe(
    Effect.map((res) => ({
      ok: res.error === undefined && res.exitCode === 0,
      stdout: res.stdout,
      out: `${res.stdout}${res.stderr}`.trim(),
    })),
  );

const warnTempRefCleanup = (tempRef: string, detail: string) =>
  Console.error(`warning: failed to remove temporary git ref ${tempRef}: ${detail}`);

const cleanupTempRef = (home: string, tempRef: string) =>
  runHostProcess("git", ["-C", home, "update-ref", "-d", tempRef], { writer: true }).pipe(
    Effect.flatMap((res) => {
      if (res.error === undefined && res.exitCode === 0) return Effect.void;
      const out = `${res.stdout}${res.stderr}`.trim();
      const detail =
        res.error !== undefined
          ? out === ""
            ? res.error.message
            : `${res.error.message}: ${out}`
          : out !== ""
            ? out
            : `exit ${res.exitCode ?? "without status"}`;
      return warnTempRefCleanup(tempRef, detail);
    }),
    Effect.catch((error) =>
      warnTempRefCleanup(
        tempRef,
        typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof error.message === "string"
          ? error.message
          : String(error),
      ),
    ),
  );

interface PorcelainV2Status {
  readonly hasLocalChanges: boolean;
  readonly branch: string | undefined;
  readonly upstream: string | undefined;
  readonly hasAheadBehind: boolean;
  readonly headOid: string | undefined;
}

const parsePorcelainV2Status = (stdout: string): PorcelainV2Status => {
  let hasLocalChanges = false;
  let branch: string | undefined;
  let upstream: string | undefined;
  let hasAheadBehind = false;
  let headOid: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") continue;
    if (line.startsWith("# ")) {
      if (line.startsWith("# branch.head ")) {
        const head = line.slice("# branch.head ".length).trim();
        if (head !== "" && head !== "(detached)") branch = head;
      } else if (line.startsWith("# branch.upstream ")) {
        upstream = line.slice("# branch.upstream ".length).trim();
      } else if (line.startsWith("# branch.ab ")) {
        hasAheadBehind = true;
      } else if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        if (oid !== "" && oid !== "(initial)") headOid = oid;
      }
    } else {
      hasLocalChanges = true;
    }
  }
  return { hasLocalChanges, branch, upstream, hasAheadBehind, headOid };
};

const parseGitConfigAll = (stdout: string): ReadonlyArray<string> => {
  if (stdout === "") return [];
  const normalized = stdout.endsWith("\r\n")
    ? stdout.slice(0, -2)
    : stdout.endsWith("\n")
      ? stdout.slice(0, -1)
      : stdout;
  return normalized.split(/\r?\n/).map((line) => line.trim());
};

const isCommitOid = (value: string): boolean =>
  /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value);

export const updateCheckout = (home: string, skipSync: boolean) =>
  Effect.gen(function* () {
    const { VERSION_PROBE_LIMIT_MS } = yield* Effect.promise(loadDepsModule);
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
      return yield* failBail("git --version timed out - cannot update the kit checkout");
    }
    if (version.exitCode !== 0) {
      return yield* failBail("git not found - cannot update the kit checkout");
    }

    const status = yield* git(home, [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (!status.ok) return yield* failBail(`git status failed in ${home}: ${status.out}`);
    const parsed = parsePorcelainV2Status(status.stdout);
    if (parsed.hasLocalChanges) {
      return yield* failBail(
        `kit checkout ${home} has local changes - commit or stash them, then re-run ${updateRetry(skipSync)}`,
      );
    }
    if (parsed.headOid === undefined) {
      return yield* failBail(`kit checkout ${home} has no commits (unborn HEAD) - cannot update`);
    }
    if (
      parsed.branch === undefined ||
      parsed.upstream === undefined ||
      parsed.upstream === "" ||
      !parsed.hasAheadBehind
    ) {
      return yield* failBail(
        "current branch has no upstream - set one (git branch --set-upstream-to) or update manually",
      );
    }
    const remoteRes = yield* git(home, ["config", "--get", "--", `branch.${parsed.branch}.remote`]);
    const mergeRes = yield* git(home, [
      "config",
      "--get-all",
      "--",
      `branch.${parsed.branch}.merge`,
    ]);
    const merges = mergeRes.ok ? parseGitConfigAll(mergeRes.stdout) : [];
    if (merges.length > 1) {
      return yield* failBail(
        "current branch has multiple configured upstream merge refs - update manually",
      );
    }
    const remote = remoteRes.ok ? remoteRes.stdout.trim() : "";
    const mergeRef = merges[0] ?? "";
    if (remote === "" || mergeRef === "") {
      return yield* failBail(
        "current branch has no upstream - set one (git branch --set-upstream-to) or update manually",
      );
    }
    const expectedHeadRef = `refs/heads/${parsed.branch}`;
    const upstream = parsed.upstream;
    const before = parsed.headOid;
    const entry = join(home, "cli", "src", "main.ts");
    const snapshot = yield* captureBun(() => entry);
    yield* Effect.promise(loadPostUpdateModules);
    const preInstall: PreInstallPhase = { kind: "pre-install", retry: updateRetry(skipSync) };
    const install: UpdatePhase = { kind: "install", home, skipSync };
    const lockFile = join(home, "bun.lock");
    const installStamp = join(home, "node_modules", ".docks-kit-bun.lock");
    const tempRef = `refs/docks-kit/update-${process.pid}-${randomBytes(6).toString("hex")}`;
    const mergeOutcome = yield* Effect.gen(function* () {
      const fetched = yield* git(home, ["fetch", "--", remote, `+${mergeRef}:${tempRef}`], true);
      if (!fetched.ok) {
        return yield* failBail(`git fetch failed:\n${fetched.out}`);
      }
      const targetRes = yield* git(home, ["rev-parse", "--verify", `${tempRef}^{commit}`]);
      const target = targetRes.stdout.trim();
      if (!targetRes.ok || !isCommitOid(target)) {
        return yield* failBail(
          `git rev-parse --verify ${tempRef}^{commit} failed:\n${targetRes.out}`,
        );
      }
      if (target === before) return { changed: false as const };

      const countsRes = yield* git(home, [
        "rev-list",
        "--left-right",
        "--count",
        `${before}...${target}`,
      ]);
      if (!countsRes.ok) {
        return yield* failBail(`git rev-list --left-right --count failed:\n${countsRes.out}`);
      }
      const countsMatch = /^(\d+)\s+(\d+)$/.exec(countsRes.out);
      if (countsMatch === null) {
        return yield* failBail(`git rev-list --left-right --count failed:\n${countsRes.out}`);
      }
      const ahead = Number(countsMatch[1]);
      const behind = Number(countsMatch[2]);
      if (ahead > 0 && behind > 0) {
        return yield* failBail(
          `git pull --ff-only failed (diverged history?):\nlocal branch and ${upstream} have diverged`,
        );
      }
      if (behind === 0) return { changed: false as const };

      const diffRes = yield* git(home, [
        "diff",
        "--name-only",
        before,
        target,
        "--",
        "bun.lock",
        "package.json",
      ]);
      if (!diffRes.ok) {
        return yield* failBail(`git diff --name-only failed:\n${diffRes.out}`);
      }
      const touched = diffRes.stdout.split(/\r?\n/);
      const needsReinstall = touched.includes("bun.lock") || touched.includes("package.json");
      const verifyHeadRef = (stage: "before merge" | "after merge") =>
        Effect.gen(function* () {
          const refRes = yield* git(home, ["symbolic-ref", "--quiet", "HEAD"]);
          if (!refRes.ok && refRes.out !== "") {
            return yield* failBail(`git symbolic-ref HEAD failed ${stage}:\n${refRes.out}`);
          }
          const currentRef = refRes.ok ? refRes.stdout.trim() : "";
          if (currentRef !== expectedHeadRef) {
            const actual = currentRef === "" ? "detached HEAD" : currentRef;
            return yield* failBail(
              `HEAD changed from ${expectedHeadRef} to ${actual} ${stage} - update aborted`,
            );
          }
          return undefined;
        });
      const stampRemoved = needsReinstall;
      if (needsReinstall) {
        yield* bunExecutable(snapshot, entry, preInstall);
        yield* verifyHeadRef("before merge");
        const removeError = removeInstallStamp(installStamp);
        if (removeError !== undefined) {
          return yield* phaseFailure(preInstall, `${removeError} - fix the cause`);
        }
      }
      yield* verifyHeadRef("before merge");
      const merged = yield* git(home, ["merge", "--ff-only", target], true);
      if (!merged.ok) return yield* failBail(`git merge --ff-only failed:\n${merged.out}`);
      yield* verifyHeadRef("after merge");
      const afterRes = yield* git(home, ["rev-parse", "HEAD"]);
      const after = afterRes.stdout.trim();
      if (!afterRes.ok || after === "") {
        return yield* failBail(`git rev-parse HEAD failed:\n${afterRes.out}`);
      }
      if (after !== target) {
        const beforeAncestorRes = yield* git(home, ["merge-base", "--is-ancestor", before, after]);
        if (!beforeAncestorRes.ok) {
          return yield* failBail(
            `HEAD moved unexpectedly from ${before.slice(0, 7)} to ${after.slice(0, 7)} during update`,
          );
        }
        const targetAncestorRes = yield* git(home, ["merge-base", "--is-ancestor", target, after]);
        if (!targetAncestorRes.ok) {
          return yield* failBail(
            `HEAD moved unexpectedly from ${before.slice(0, 7)} to ${after.slice(0, 7)} without incorporating ${target.slice(0, 7)} during update`,
          );
        }
      }
      return { changed: true as const, target, after, behind, needsReinstall, stampRemoved };
    }).pipe(Effect.ensuring(cleanupTempRef(home, tempRef)));

    const changed = mergeOutcome.changed;
    if (mergeOutcome.changed) {
      let { needsReinstall } = mergeOutcome;
      const { target, after, behind, stampRemoved } = mergeOutcome;
      let actualCount = behind;
      if (after !== target) {
        const countRes = yield* git(home, ["rev-list", "--count", `${before}..${after}`]);
        const countText = countRes.stdout.trim();
        if (!countRes.ok || !/^\d+$/.test(countText)) {
          return yield* failBail(`git rev-list --count failed:\n${countRes.out}`);
        }
        actualCount = Number(countText);
        const actualDiffRes = yield* git(home, [
          "diff",
          "--name-only",
          before,
          after,
          "--",
          "bun.lock",
          "package.json",
        ]);
        if (!actualDiffRes.ok) {
          return yield* failBail(`git diff --name-only failed:\n${actualDiffRes.out}`);
        }
        const actualTouched = actualDiffRes.stdout.split(/\r?\n/);
        needsReinstall =
          needsReinstall ||
          actualTouched.includes("bun.lock") ||
          actualTouched.includes("package.json");
        if (needsReinstall && !stampRemoved) {
          const removeError = removeInstallStamp(installStamp);
          if (removeError !== undefined) {
            return yield* phaseFailure(install, removeError);
          }
        }
      }
      yield* Console.log(
        `Updated ${before.slice(0, 7)}..${after.slice(0, 7)} (${actualCount} commit(s) from ${upstream}).`,
      );
      if (needsReinstall) {
        const lockSnapshot = readLockSnapshot(lockFile);
        if (!lockSnapshot.ok) {
          return yield* phaseFailure(
            lockSnapshot.missing ? { ...install, restoreLockfile: true } : install,
            lockSnapshot.message,
          );
        }
        const installBun = yield* bunExecutable(snapshot, entry, install);
        const res = yield* runChild(
          installBun,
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
        const currentLock = readLockSnapshot(lockFile);
        if (!currentLock.ok) {
          return yield* phaseFailure(
            currentLock.missing ? { ...install, restoreLockfile: true } : install,
            currentLock.message,
          );
        }
        if (!lockSnapshot.bytes.equals(currentLock.bytes)) {
          return yield* phaseFailure(install, "bun.lock changed during the install");
        }
        const writeError = writeInstallStamp(home, lockSnapshot.bytes);
        if (writeError !== undefined) {
          return yield* phaseFailure(install, writeError);
        }
      }
    } else {
      yield* Console.log(
        `Already at the latest version (${before.slice(0, 7)}, upstream ${upstream}).`,
      );
    }

    if (!(yield* activeTargetHasFullSync)) return yield* printPluginOnlySteps();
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
  }).pipe(Effect.catchTag("BailExit", ({ message, code }) => bail(message, code)));
