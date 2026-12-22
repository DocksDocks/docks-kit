import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { bin as packageBin, version } from "../../../../package.json" with { type: "json" };

const REPO = realpathSync(join(import.meta.dirname, "../../../.."));
const BUNDLE = join(REPO, "cli/dist/docks-kit.js");
const SOURCE = join(REPO, "cli/src/main.ts");
const RUN_FLAGS = ["--no-env-file", "--no-install"];
const HELP = "docks-kit <subcommand> [flags]";
const CASES = [
  [["--version"], 0, version],
  [["-v"], 0, version],
  [["--", "--version"], 0, version],
  [["--", "--", "--version"], 1, 'Unexpected positional argument: "--version"', HELP],
  [["docs", "--", "--version"], 2, "Unknown topic '--version'"],
  [["--ultrafast", "--version", "--fast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["--version", "--fast", "--ultrafast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["-v", "--fast", "--ultrafast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["--help"], 0, HELP],
  [["docs", "install"], 0, "# Installing docks-kit"],
  [["sync", "--dry-run"], 0, "--- Sync complete ---"],
  [
    ["toolchain", "ensure", "bun", "--dry-run"],
    0,
    `[dry-run] bun present (${process.versions["bun"] ?? ""})`,
  ],
  [["sync", "omp", "--dry-run"], 1, 'Unexpected positional argument: "omp"'],
  [["sync", "--dry-run", "--prune"], 2, "unknown flag --prune for 'sync'"],
] as const;

type Candidate = readonly [name: string, command: string, prefix: readonly string[]];

const PARALLELISM = Math.max(2, Math.min(8, availableParallelism()));
const DEFAULT_MAX_BUFFER = 1024 * 1024;

function run(
  command: string,
  args: readonly string[],
  expected: number,
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
  timeout = 15_000,
) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    timeout,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!result.error && !result.signal && result.status === expected) return result;
  const call = `${command} ${args.join(" ")} in ${cwd}`;
  if (result.error) {
    const reason =
      "code" in result.error && result.error.code === "ETIMEDOUT"
        ? `timed out after ${timeout} ms`
        : result.error.message;
    throw new Error(`${call}: ${reason}`, { cause: result.error });
  }
  const reason = result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
  throw new Error(
    `${call}: ${reason}, expected exit ${expected}\n${result.stdout.toString()}${result.stderr.toString()}`,
  );
}

export function runAsync(
  command: string,
  args: readonly string[],
  expected: number,
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
  timeout = 15_000,
  maxBuffer = DEFAULT_MAX_BUFFER,
): Promise<{ readonly stdout: Buffer; readonly stderr: Buffer }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    readonly stdout: Buffer;
    readonly stderr: Buffer;
  }>();
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let settled = false;
  const call = `${command} ${args.join(" ")} in ${cwd}`;
  const killProcessTree = (): void => {
    if (process.platform !== "win32" && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    } else {
      child.kill("SIGKILL");
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  };
  const failOverflow = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    killProcessTree();
    const overflow = Object.assign(new Error(`spawn ${command} ENOBUFS`), { code: "ENOBUFS" });
    reject(new Error(`${call}: ${overflow.message}`, { cause: overflow }));
  };
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stdout.on("data", (chunk: Buffer) => {
    if (settled) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxBuffer) {
      failOverflow();
      return;
    }
    stdoutChunks.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (settled) return;
    stderrBytes += chunk.length;
    if (stderrBytes > maxBuffer) {
      failOverflow();
      return;
    }
    stderrChunks.push(chunk);
  });
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    killProcessTree();
    reject(new Error(`${call}: timed out after ${timeout} ms`));
  }, timeout);
  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(new Error(`${call}: ${error.message}`, { cause: error }));
  });
  child.on("close", (status, signal) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const stdout = Buffer.concat(stdoutChunks);
    const stderr = Buffer.concat(stderrChunks);
    if (signal === null && status === expected) {
      resolve({ stdout, stderr });
      return;
    }
    const reason = signal ? `signal ${signal}` : `exit ${status}`;
    reject(
      new Error(
        `${call}: ${reason}, expected exit ${expected}\n${stdout.toString()}${stderr.toString()}`,
      ),
    );
  });
  return promise;
}

export async function settleOrdered<T>(tasks: ReadonlyArray<Promise<T>>): Promise<Array<T>> {
  const settled = await Promise.allSettled(tasks);
  const values: Array<T> = [];
  for (const entry of settled) {
    if (entry.status === "rejected") throw entry.reason;
    values.push(entry.value);
  }
  return values;
}

export async function runPool<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  const errors: Array<unknown> = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLELISM, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          await work(items[index]);
        } catch (error) {
          errors[index] = error;
        }
      }
    }),
  );
  for (const error of errors) {
    if (error !== undefined) throw error;
  }
}

const CHECKOUTS = [
  ["changed", "sync", 0],
  ["changed", "sync", 37],
  ["changed", "--no-sync", 0],
  ["changed", "plugin-only", 0],
  ["changed", "stale-lock", 1],
  ["current", "--no-sync", 0],
  ["current", "plugin-only", 0],
  ["changed", "missing-bun", 1],
  ["current", "missing-bun", 1],
  ["changed", "missing-bun", 1, "symlink"],
  ["current", "missing-bun", 1, "symlink"],
  ["changed", "missing-bun", 1, "hardlink"],
  ["current", "missing-bun", 1, "hardlink"],
  ["current", "entry-alias", 1],
  ["changed", "pulled-alias", 1],
  ["source-only", "pulled-alias", 1],
  ["changed", "unlaunchable-bun", 1],
] as const;

const GIT = `#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  if [ -e "$EVENTS" ]; then echo recursive >> "$EVENTS"; exit 1; fi
  echo update >> "$EVENTS"
  exit 0
fi
[ "$1" = -C ] && [ "$2" = "$DOCKS_KIT_HOME" ] || exit 1
shift 2
cd "$DOCKS_KIT_HOME"
case "$# $*" in
  "3 --no-optional-locks status --porcelain") ;;
  "4 rev-parse --abbrev-ref --symbolic-full-name @{u}") echo origin/main ;;
  "2 rev-parse HEAD") if [ -f .git/next.ts ]; then echo 1111111; else echo 2222222; fi ;;
  "2 pull --ff-only")
    echo pull >> "$EVENTS"
    if [ -f .git/next.json ]; then /bin/mv .git/next.json package.json; fi
    if [ -f .git/next.ts ]; then /bin/mv .git/next.ts cli/src/main.ts; fi ;;
  "3 rev-list --count 1111111..2222222") echo 1 ;;
  "4 diff --name-only 1111111 2222222")
    if [ -f .git/source-only ]; then echo cli/src/main.ts; else echo package.json; fi ;;
  *) echo unexpected-git >> "$EVENTS"; exit 1 ;;
esac
`;

const EXTERNAL_BUN = `#!/bin/sh
set -eu
if [ "$#" -eq 2 ] && [ "$1" = install ] && [ "$2" = --frozen-lockfile ] && [ "$(pwd)" = "$DOCKS_KIT_HOME" ]; then
  echo frozen >> "$EVENTS"
elif [ "$#" -eq 2 ] && [ "$1" = "$DOCKS_KIT_HOME/cli/src/main.ts" ] && [ "$2" = sync ]; then
  echo source >> "$EVENTS"
else
  echo unexpected-bun >> "$EVENTS"
  exit 1
fi
exec "$PARITY_RUNTIME" "$@"
`;

const UNLAUNCHABLE_BUN = '#!/no-docks-kit-interpreter\necho unexpected-bun >> "$EVENTS"\nexit 1\n';

function syncEntry(phase: string, status: number): string {
  return `import { appendFileSync } from "node:fs";
appendFileSync(process.env.EVENTS, JSON.stringify(["${phase}", process.cwd(), ...process.argv.slice(1)]) + "\\n");
process.exit(${status});
`;
}

function writeExecutableEntry(entry: string): void {
  writeFileSync(entry, `#!${process.execPath}\n${syncEntry("current", 37)}`, { mode: 0o755 });
}

function recordFullSync(home: string): void {
  const configRoot = join(home, ".omp");
  const agentDir = join(configRoot, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, ".docks-kit-full-sync.json"),
    JSON.stringify({ version: 1, agentDir, configRoot, dataRoot: configRoot }),
  );
}

function assertBunRecovery(stdout: Buffer, stderr: Buffer, label: string): void {
  assert.match(stderr.toString(), /Bun.*PATH|PATH.*Bun/, label);
  assert.doesNotMatch(stdout.toString(), /unknown command/i, label);
  assert.doesNotMatch(stderr.toString(), /unknown command/i, label);
}

async function checkCheckout(
  root: string,
  [name, command, prefix]: Candidate,
  [head, mode, status, alias]: (typeof CHECKOUTS)[number],
): Promise<void> {
  const label = `${name}-${head}-${mode}-${status}${alias ? `-${alias}` : ""}`;
  const dir = mkdtempSync(join(root, `${label}-`));
  const cwd = join(dir, "unrelated");
  const home = join(dir, "home");
  const kit = join(dir, "kit checkout");
  const bin = join(dir, "bin");
  const entry = join(kit, "cli/src/main.ts");
  const events = join(dir, "events");
  const env = {
    HOME: home,
    DOCKS_KIT_HOME: kit,
    PATH: bin,
    TMPDIR: dir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    EVENTS: events,
  };
  for (const folder of [cwd, home, bin, join(kit, ".git"), join(kit, "cli/src")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(bin, "git"), GIT, { mode: 0o755 });
  symlinkSync("/bin/sh", join(bin, "sh"));
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho unexpected-npm >> "$EVENTS"\nexit 1\n', {
    mode: 0o755,
  });
  if (mode !== "plugin-only") recordFullSync(home);

  const manifest = { name: "docks-kit", version: "1.0.0" };
  if (mode === "entry-alias") {
    writeExecutableEntry(entry);
    linkSync(entry, join(bin, "bun"));
  } else {
    writeFileSync(entry, syncEntry("before", 19));
  }
  const expected = ["update", "pull"];
  const bun = join(bin, "bun");
  const external = name === "native" && head === "changed" && mode !== "missing-bun";
  if (mode === "pulled-alias") {
    writeFileSync(bun, '#!/bin/sh\necho unexpected-bun >> "$EVENTS"\nexit 1\n', { mode: 0o755 });
    symlinkSync(bun, join(kit, ".git/next.ts"));
    if (head === "source-only") writeFileSync(join(kit, ".git/source-only"), "");
  } else if (mode === "unlaunchable-bun") {
    writeFileSync(bun, UNLAUNCHABLE_BUN, { mode: 0o755 });
  } else if (external) {
    writeFileSync(bun, EXTERNAL_BUN, { mode: 0o755 });
    expected.push("frozen");
  }
  if (head === "changed") {
    const dependencies: Record<string, string> = {};
    const dependency = (pkg: string) => {
      mkdirSync(join(kit, pkg));
      writeFileSync(join(kit, pkg, "package.json"), JSON.stringify({ ...manifest, name: pkg }));
      dependencies[pkg] = `file:./${pkg}`;
    };
    dependency("local");
    writeFileSync(join(kit, "package.json"), JSON.stringify({ ...manifest, dependencies }));
    await runAsync(process.execPath, ["install", "--lockfile-only", "--ignore-scripts"], 0, {
      cwd: kit,
      env,
    });
    if (mode === "stale-lock") dependency("extra");
    writeFileSync(
      join(kit, ".git/next.json"),
      JSON.stringify({
        ...manifest,
        version: "1.0.1",
        dependencies,
        scripts: { postinstall: 'echo install >> "$EVENTS"' },
      }),
    );
    if (mode !== "pulled-alias")
      writeFileSync(join(kit, ".git/next.ts"), syncEntry("after", status));
    if (status !== 1) expected.push("install");
  } else {
    writeFileSync(join(kit, "package.json"), JSON.stringify(manifest));
  }
  if (mode === "sync") {
    if (external) expected.push("source");
    expected.push(JSON.stringify(["after", cwd, entry, "sync"]));
  }

  if (alias === "symlink") symlinkSync(command, join(bin, "bun"));
  if (alias === "hardlink") linkSync(command, join(bin, "bun"));
  const args = [...prefix, "update"];
  if (mode === "--no-sync") args.push(mode);
  const { stdout, stderr } = await runAsync(command, args, status, {
    cwd,
    env: external ? { ...env, PARITY_RUNTIME: process.execPath } : env,
  });
  assert.equal(readFileSync(events, "utf8"), `${expected.join("\n")}\n`, label);
  if (mode === "unlaunchable-bun") {
    assert.match(stderr.toString(), /ENOENT|no such file/i, label);
    assert.ok(stderr.includes("bun install --frozen-lockfile"), label);
    assert.ok(stderr.includes(kit), label);
  }
  if (mode === "missing-bun" || mode === "entry-alias" || mode === "pulled-alias") {
    assertBunRecovery(stdout, stderr, label);
    if (mode === "pulled-alias") assert.ok(stderr.includes(entry), label);
    if (head === "changed") {
      assert.ok(stderr.includes("bun install --frozen-lockfile"), label);
      assert.ok(stderr.includes(kit), label);
    } else {
      assert.ok(stderr.includes("'docks-kit sync'"), label);
    }
  }
  if (mode === "stale-lock")
    assert.ok(stderr.includes("bun install --frozen-lockfile' failed"), label);
  if (mode === "--no-sync") assert.ok(stdout.includes("Run: docks-kit sync"), label);
  if (mode === "plugin-only") assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
}

const PACKAGE_UPDATES = [
  ["npm", "sync", 0],
  ["npm", "sync", 37],
  ["npm", "--no-sync", 0],
  ["npm", "plugin-only", 0],
  ["npm", "directory-entry", 1],
  ["bun", "sync", 0],
  ["bun", "sync", 37],
  ["bun", "--no-sync", 0],
  ["npm", "retargeted-bun", 1],
  ["npm", "renamed-bun", 1],
  ["npm", "rewritten-bun", 1],
  ["npm", "unlaunchable-bun", 1],
  ["npm", "retained-entry", 1],
  ["npm", "previous-entry", 1],
  ["npm", "changed-bin", 1],
  ["npm", "selected-entry", 1],
  ["npm", "removed-home", 37],
] as const;

const CURRENT_PACKAGES = [
  ["npm", "direct", "sync", 1],
  ["npm", "symlink", "sync", 1],
  ["npm", "hardlink", "sync", 1],
  ["npm", "external", "sync", 37],
  ["npm", "symlink", "--no-sync", 0],
  ["npm", "hardlink", "plugin-only", 0],
  ["bun", "direct", "sync", 1],
  ["bun", "symlink", "sync", 1],
  ["bun", "hardlink", "sync", 1],
  ["bun", "symlink", "--no-sync", 1],
  ["bun", "image", "sync", 1],
  ["bun", "retargeted-entry", "sync", 1],
  ["bun", "relative", "sync", 1],
  ["bun", "unlaunchable", "sync", 1],
  ["bun", "unlaunchable", "--no-sync", 1],
  ["bun", "manager-exit", "sync", 1],
  ["bun", "external", "sync", 37],
] as const;

const GLOBAL_MANAGER = `#!/bin/sh
set -eu
manager=\${0##*/}
case "$manager $# $*" in
  "npm 4 install -g --prefer-online docks-kit@latest"|"bun 4 add -g --no-cache docks-kit@latest")
    echo "$manager update" >> "$EVENTS"
    if [ "$DOCKS_KIT_HOME" = "$PARITY_GLOBAL/node_modules/docks-kit" ]; then
      if [ -f "$DOCKS_KIT_HOME/next.json" ]; then
        /bin/mv "$DOCKS_KIT_HOME/next.json" "$DOCKS_KIT_HOME/package.json"
        echo retargeted-entry >> "$EVENTS"
      fi
      exit 0
    fi
    if [ -f "$DOCKS_KIT_HOME/remove-home" ]; then
      /bin/mv "$DOCKS_KIT_HOME" "$DOCKS_KIT_HOME.old"
      exit 0
    fi
    /bin/mv "$DOCKS_KIT_HOME/docks-kit" "$DOCKS_KIT_HOME/previous"
    if [ -f "$DOCKS_KIT_HOME/next.json" ]; then
      /bin/mv "$DOCKS_KIT_HOME/next.json" "$DOCKS_KIT_HOME/package.json"
      echo changed-bin >> "$EVENTS"
    fi
    if [ -f "$DOCKS_KIT_HOME/replacement" ]; then
      /bin/mv "$DOCKS_KIT_HOME/replacement" "$DOCKS_KIT_HOME/docks-kit"
      echo replaced >> "$EVENTS"
    elif [ -f "$DOCKS_KIT_HOME/renamed-bun" ]; then
      /bin/mv "$DOCKS_KIT_HOME/renamed-bun" "$PARITY_BUN"
      echo renamed-bun >> "$EVENTS"
    elif [ -f "$DOCKS_KIT_HOME/rewritten-bun" ]; then
      /bin/cat "$DOCKS_KIT_HOME/rewritten-bun" > "$PARITY_BUN"
      echo rewritten-bun >> "$EVENTS"
    fi ;;
  "npm 2 root -g")
    echo "npm root" >> "$EVENTS"
    printf '%s/node_modules\\n' "$PARITY_GLOBAL" ;;
  "bun 3 pm -g ls")
    echo "bun root" >> "$EVENTS"
    printf '%s node_modules (1)\\n' "$PARITY_GLOBAL" ;;
  "bun 2 $PARITY_ENTRY sync")
    echo runtime >> "$EVENTS"
    exec "$PARITY_RUNTIME" "$@" ;;
  *) echo "unexpected $manager $*" >> "$EVENTS"; exit 1 ;;
esac
`;

function packageFixture(root: string, manager: "npm" | "bun", label: string) {
  const dir = mkdtempSync(join(root, `${label}-`));
  const cwd = join(dir, "unrelated");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const bun = join(bin, "bun");
  const globalDir = join(dir, manager === "bun" ? ".bun" : "npm");
  const kit = join(globalDir, "node_modules/docks-kit");
  const events = join(dir, "events");
  for (const folder of [cwd, home, bin, kit]) mkdirSync(folder, { recursive: true });
  symlinkSync("/bin/sh", join(bin, "sh"));
  writeFileSync(join(bin, "npm"), GLOBAL_MANAGER, { mode: 0o755 });
  const env = {
    HOME: home,
    DOCKS_KIT_HOME: kit,
    PATH: bin,
    TMPDIR: dir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    EVENTS: events,
    PARITY_GLOBAL: globalDir,
  };
  return { dir, cwd, kit, bin, bun, events, env };
}

async function checkCurrentPackage(
  root: string,
  native: string,
  [manager, target, mode, status]: (typeof CURRENT_PACKAGES)[number],
): Promise<void> {
  const label = `native-${manager}-current-${target}-${mode}`;
  const { dir, cwd, kit, bin, bun, events, env } = packageFixture(root, manager, label);
  if (mode !== "plugin-only") recordFullSync(env.HOME);
  const file = target === "direct" ? "bun" : "current entry.js";
  const entry = join(kit, file);
  const manifest = (path: string) =>
    JSON.stringify({ name: "docks-kit", version: "1.0.0", bin: { "docks-kit": path } });
  writeFileSync(join(kit, "package.json"), manifest(file));
  writeExecutableEntry(entry);
  writeFileSync(events, "");
  const expected: string[] = [];
  if (target === "direct") env.PATH = `${kit}:${bin}`;
  if (target === "symlink") symlinkSync(entry, bun);
  if (target === "hardlink") linkSync(entry, bun);
  if (target === "image") linkSync(native, bun);
  if (target === "relative") {
    writeFileSync(bun, '#!/bin/sh\necho unexpected-bun >> "$EVENTS"\nexit 1\n', { mode: 0o755 });
    env.PATH = "../bin";
  }
  if (target === "unlaunchable") {
    writeFileSync(bun, "#!/no-docks-kit-interpreter\nexit 1\n", { mode: 0o755 });
  }
  if (target === "manager-exit") {
    writeFileSync(bun, '#!/bin/sh\necho manager >> "$EVENTS"\nexit 41\n', { mode: 0o755 });
    expected.push("manager");
  }
  if (target === "external" || target === "retargeted-entry") {
    const runtime = join(dir, "bun");
    writeFileSync(runtime, GLOBAL_MANAGER, { mode: 0o755 });
    symlinkSync(runtime, bun);
    if (target === "retargeted-entry") {
      symlinkSync(runtime, join(kit, "manager"));
      writeFileSync(join(kit, "next.json"), manifest("manager"));
      expected.push("bun update", "retargeted-entry");
    }
  }
  if (manager === "npm" || target === "external") {
    expected.push(`${manager} update`, `${manager} root`);
  }
  if (target === "external") {
    expected.push("runtime", JSON.stringify(["current", cwd, entry, "sync"]));
  }

  const args = mode === "--no-sync" ? ["update", mode] : ["update"];
  const { stdout, stderr } = await runAsync(native, args, status, {
    cwd,
    env: {
      ...env,
      PARITY_ENTRY: entry,
      PARITY_RUNTIME: target === "external" ? process.execPath : undefined,
    },
  });
  assert.equal(
    readFileSync(events, "utf8"),
    expected.length ? `${expected.join("\n")}\n` : "",
    label,
  );
  if (target === "manager-exit") {
    assert.ok(
      stderr.includes("global package update failed (bun add -g --no-cache docks-kit@latest)"),
      label,
    );
    assert.ok(!stderr.includes("PATH"), label);
  } else if (status === 1) {
    assertBunRecovery(stdout, stderr, label);
    const retry = mode === "--no-sync" ? "'docks-kit update --no-sync'" : "'docks-kit update'";
    assert.ok(stderr.includes(manager === "npm" ? "'docks-kit sync'" : retry), label);
    if (target === "relative") assert.ok(stderr.includes("absolute"), label);
    if (target === "unlaunchable") {
      assert.ok(stderr.includes(bun), label);
      assert.match(stderr.toString(), /ENOENT|no such file/i, label);
    }
  }
  if (manager === "npm") assert.ok(stdout.includes("Already at the latest version"), label);
  if (mode === "--no-sync" && status === 0)
    assert.ok(stdout.includes("Run: docks-kit sync"), label);
  if (mode === "plugin-only") assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
}

async function checkPackageUpdate(
  root: string,
  native: string,
  [manager, mode, status]: (typeof PACKAGE_UPDATES)[number],
): Promise<void> {
  const label = `native-${manager}-${mode}-${status}`;
  const { dir, cwd, kit, bin, bun, events, env } = packageFixture(root, manager, label);
  if (mode !== "plugin-only") recordFullSync(env.HOME);
  const command = join(kit, "docks-kit");
  const globalDir = join(dir, "selected global");
  const updated = join(globalDir, "node_modules/docks-kit");
  const file = "fresh entry.js";
  const entry = join(updated, file);
  mkdirSync(updated, { recursive: true });
  linkSync(native, command);
  const oldManifest = (script: string) =>
    JSON.stringify({ name: "docks-kit", version: "1.0.0", bin: script });
  const original = "original entry.js";
  const retained = mode === "retained-entry" || mode === "previous-entry";
  writeFileSync(join(kit, "package.json"), oldManifest(retained ? original : "docks-kit"));
  writeFileSync(
    join(updated, "package.json"),
    JSON.stringify({ name: "docks-kit", version: "1.0.1", bin: { "docks-kit": file } }),
  );
  if (mode === "removed-home" || mode === "unlaunchable-bun")
    writeFileSync(join(kit, "remove-home"), "");
  const expected = [`${manager} update`];
  if (mode === "directory-entry") {
    mkdirSync(entry);
  } else if (mode === "selected-entry") {
    writeExecutableEntry(entry);
    symlinkSync(entry, bun);
  } else {
    writeFileSync(
      entry,
      `if (process.env.DOCKS_KIT_HOME !== import.meta.dirname) throw new Error("stale kit home");\n${syncEntry("after", status)}`,
    );
  }
  if (retained || mode === "changed-bin") {
    const previous = join(kit, original);
    writeExecutableEntry(previous);
    symlinkSync(previous, bun);
    if (mode !== "retained-entry") {
      writeFileSync(
        join(kit, "next.json"),
        oldManifest(mode === "previous-entry" ? "previous" : original),
      );
      expected.push("changed-bin");
    }
  } else if (mode === "retargeted-bun") {
    symlinkSync(command, bun);
    writeFileSync(join(kit, "replacement"), '#!/bin/sh\necho replacement >> "$EVENTS"\nexit 1\n', {
      mode: 0o755,
    });
    expected.push("replaced");
  } else if (mode === "renamed-bun" || mode === "rewritten-bun") {
    const shim = (phase: "original" | "replaced") =>
      `#!/bin/sh\necho ${phase} >> "$EVENTS"\nexit 1\n`;
    writeFileSync(bun, shim("original"), { mode: 0o755 });
    writeFileSync(join(kit, mode), shim("replaced"), { mode: 0o755 });
    if (mode === "rewritten-bun") {
      const old = new Date("2000-01-01T00:00:00Z");
      utimesSync(bun, old, old);
    }
    expected.push(mode);
  } else if (mode === "unlaunchable-bun") {
    writeFileSync(bun, UNLAUNCHABLE_BUN, { mode: 0o755 });
  } else if (mode !== "selected-entry") {
    linkSync(join(bin, "npm"), bun);
  }
  expected.push(`${manager} root`);
  const beforeRewrite = mode === "rewritten-bun" ? statSync(bun) : undefined;

  const args = mode === "--no-sync" ? ["update", mode] : ["update"];
  const { stdout, stderr } = await runAsync(command, args, status, {
    cwd,
    env: {
      ...env,
      PARITY_GLOBAL: globalDir,
      PARITY_ENTRY: entry,
      PARITY_BUN: bun,
      PARITY_RUNTIME: mode === "sync" || mode === "removed-home" ? process.execPath : undefined,
    },
  });
  if (mode === "sync" || mode === "removed-home") {
    expected.push("runtime", JSON.stringify(["after", cwd, entry, "sync"]));
  } else {
    assert.ok(stdout.includes("Installed 1.0.1 in the selected global package root."), label);
    if (mode === "--no-sync") assert.ok(stdout.includes("Run: docks-kit sync"), label);
    if (mode === "plugin-only")
      assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
    const advice = status === 1 ? stderr : stdout;
    assert.ok(advice.includes("DOCKS_KIT_HOME"), label);
    assert.ok(advice.includes(updated), label);
    assert.match(advice.toString(), /this package's docks-kit launcher first on PATH/, label);
    assert.ok(advice.includes("docks-kit sync"), label);
  }
  assert.equal(readFileSync(events, "utf8"), `${expected.join("\n")}\n`, label);
  if (beforeRewrite) {
    const after = statSync(bun);
    assert.equal(after.ino, beforeRewrite.ino, label);
    assert.equal(after.size, beforeRewrite.size, label);
    assert.notEqual(after.mtimeMs, beforeRewrite.mtimeMs, label);
  }
  if (status !== 1) return;
  const message = stderr.toString();
  if (mode === "directory-entry") {
    assert.ok(message.includes(entry), label);
    assert.ok(message.includes("Restore the file"), label);
    return;
  }
  assert.match(message, /\bBun\b/, label);
  if (mode === "unlaunchable-bun") {
    assert.ok(message.includes(bun), label);
    return;
  }
  assert.match(message, /\bPATH\b/, label);
  if (mode === "selected-entry") {
    assert.ok(message.includes(entry), label);
  } else if (retained || mode === "changed-bin") {
    assert.ok(message.includes(join(kit, original)), label);
  } else if (mode === "retargeted-bun") {
    assert.ok(message.includes("docks-kit"), label);
    assert.doesNotMatch(message, /Bun not found/, label);
  } else {
    assert.match(message, /\bchanged\b/, label);
  }
}

async function compare(root: string): Promise<void> {
  const cwd = join(root, "unrelated");
  const home = join(root, "home");
  const kit = join(root, "kit");
  const native = join(root, "docks-kit");
  const bun = process.execPath;
  for (const dir of [cwd, home, kit]) mkdirSync(dir);
  copyFileSync(join(REPO, "package.json"), join(kit, "package.json"));
  symlinkSync(bun, join(root, "bun"));
  const env = { HOME: home, DOCKS_KIT_HOME: kit, PATH: `${root}:/usr/bin:/bin`, TMPDIR: root };
  const context = { cwd, env };

  for (const args of [
    [...RUN_FLAGS, join(REPO, "cli/scripts/build-bundle.ts")],
    ["compile", "--no-script", BUNDLE, "--outfile", native],
  ]) {
    const { stderr } = run(bun, args, 0, context, 180_000);
    if (stderr.length > 0) process.stderr.write(stderr);
  }

  const installed = join(kit, packageBin["docks-kit"]);
  mkdirSync(join(kit, "cli/dist"), { recursive: true, mode: 0o700 });
  copyFileSync(join(REPO, packageBin["docks-kit"]), installed);
  copyFileSync(BUNDLE, join(kit, "cli/dist/docks-kit.js"));
  const traced = run(bun, [...RUN_FLAGS, installed, "--version"], 0, {
    cwd,
    env: { ...env, DOCKS_KIT_NATIVE: "trace" },
  });
  assert.equal(traced.stderr.toString(), "docks-kit: compiled\n");
  const candidates = [
    ["source", bun, [...RUN_FLAGS, SOURCE]],
    ["bundle", bun, [...RUN_FLAGS, BUNDLE]],
    ["native", native, []],
    ["installed", bun, [...RUN_FLAGS, installed]],
  ] as const;
  const [[, sourceCommand, sourcePrefix], ...others] = candidates;
  await runPool(CASES, async ([args, status, marker, help]) => {
    const [source, ...results] = await settleOrdered([
      runAsync(sourceCommand, [...sourcePrefix, ...args], status, context),
      ...others.map(([, command, prefix]) =>
        runAsync(command, [...prefix, ...args], status, context),
      ),
    ]);
    const output = status === 0 ? "stdout" : "stderr";
    const label = `source ${args.join(" ")}`;
    if (marker === version) {
      assert.equal(source.stdout.toString(), `${version}\n`, label);
      assert.equal(source.stderr.length, 0, label);
    } else if (!source[output].includes(marker)) {
      throw new Error(`${label}: missing ${JSON.stringify(marker)} on ${output}`);
    }
    if (help !== undefined) assert.ok(source.stdout.includes(help), label);
    for (let index = 0; index < others.length; index += 1) {
      const [name] = others[index];
      const result = results[index];
      for (const stream of ["stdout", "stderr"] as const) {
        if (!source[stream].equals(result[stream])) {
          throw new Error(`${name} ${args.join(" ")}: ${stream} differs from source`);
        }
      }
    }
  });
  const checkoutTasks: Array<readonly [Candidate, (typeof CHECKOUTS)[number]]> = [];
  for (const candidate of candidates) {
    for (const scenario of CHECKOUTS) {
      if (
        candidate[0] !== "native" &&
        (scenario[1] === "missing-bun" ||
          scenario[1] === "entry-alias" ||
          scenario[1] === "pulled-alias" ||
          scenario[1] === "unlaunchable-bun")
      ) {
        continue;
      }
      checkoutTasks.push([candidate, scenario]);
    }
  }
  await runPool(checkoutTasks, ([candidate, scenario]) => checkCheckout(root, candidate, scenario));
  await runPool(PACKAGE_UPDATES, (scenario) => checkPackageUpdate(root, native, scenario));
  await runPool(CURRENT_PACKAGES, (scenario) => checkCurrentPackage(root, native, scenario));
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    const usage = "Usage (macOS or Linux): bun .agents/skills/verify/scripts/bun-parity.ts";
    if (process.argv.length === 3 && process.argv[2] === "--help") {
      console.log(usage);
      process.exit(0);
    }
    console.error(usage);
    process.exit(2);
  }

  const tmp = realpathSync(tmpdir());
  if (tmp.includes(":")) {
    throw new Error('Set TMPDIR to a folder without the PATH delimiter ":"');
  }
  if (tmp.endsWith("/.bun") || tmp.includes("/.bun/")) {
    throw new Error("Set TMPDIR outside .bun so the updater recognizes the npm fixtures");
  }
  if (tmp === REPO || tmp.startsWith(`${REPO}/`)) {
    throw new Error("Set TMPDIR to a folder outside the checkout");
  }
  const root = mkdtempSync(join(tmp, "docks-kit-bun-parity-"));
  try {
    await compare(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(
    `bun-parity: source, bundle, native and installed match (${CASES.length} cases + checkout updates). Native package updates: ${PACKAGE_UPDATES.length + CURRENT_PACKAGES.length} passed.`,
  );
}
