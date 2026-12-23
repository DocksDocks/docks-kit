import {
  cpSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import manifest from "../../../package.json" with { type: "json" };
import { hostOs } from "../../src/runtime/os/index";
import { stubFolderProblem } from "../lib/goldenResources";
import { floorVersion } from "../lib/toolchainManifest";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
/** The copy of `bun.lock` that the launcher writes after a successful install. */
const INSTALL_STAMP = join("node_modules", ".docks-kit-bun.lock");
const BUN_FLOOR = floorVersion("bun");
const CURRENT_VERSION = manifest.version;
const roots: Array<string> = [];
const currentHost = hostOs().id;
const POSIX_LAUNCHER_APPLIES = currentHost === "linux" || currentHost === "darwin";
const launcherSuiteLabel = POSIX_LAUNCHER_APPLIES
  ? "checkout launcher source launch"
  : "checkout launcher source launch (skipped: docks-kit is a POSIX artifact and does not apply to this host)";

function launcherFixture(
  binaryName: string,
  binaryVersion: string | null,
  bunVersion = BUN_FLOOR,
  dependenciesInstalled = true,
): { root: string; binDir: string } {
  const root = mkdtempSync(join(tmpdir(), "docks-launcher-"));
  roots.push(root);
  const binDir = join(root, "test-bin");
  mkdirSync(join(root, "cli", "dist"), { recursive: true });
  mkdirSync(join(root, "cli", "src"), { recursive: true });
  writeFileSync(join(root, "bun.lock"), "lock 1\n");
  if (dependenciesInstalled) {
    mkdirSync(join(root, "node_modules", "effect"), { recursive: true });
    cpSync(join(root, "bun.lock"), join(root, INSTALL_STAMP));
  }
  mkdirSync(binDir, { recursive: true });
  cpSync(join(REPO_DIR, "docks-kit"), join(root, "docks-kit"));
  cpSync(join(REPO_DIR, "package.json"), join(root, "package.json"));
  chmodSync(join(root, "docks-kit"), 0o755);
  writeFileSync(join(root, "cli", "src", "main.ts"), "// launcher test fixture\n");

  const binary = join(root, "cli", "dist", binaryName);
  const versionProbe = binaryVersion === null ? ":" : `printf '%s\\n' '${binaryVersion}'`;
  writeFileSync(
    binary,
    `#!/bin/bash
if [[ "\${1:-}" == "--version" ]]; then
  ${versionProbe}
else
  printf 'compiled:%s\\n' "$*"
fi
`,
  );
  chmodSync(binary, 0o755);

  const bun = join(binDir, "bun");
  writeFileSync(
    bun,
    `#!/bin/bash
if [[ "\${1:-}" == "--version" ]]; then
  printf '%s\\n' '${bunVersion}'
elif [[ "\${2:-}" == "--version" ]]; then
  printf '%s\\n' '${CURRENT_VERSION}'
elif [[ "\${1:-}" == "install" ]]; then
  if [[ -e fail-install ]]; then exit 7; fi
  printf '%s\\n' "$*" >> bun-install.log
  mkdir -p node_modules/effect
  if [[ -e rewrite-lock ]]; then cp rewrite-lock bun.lock; fi
else
  shift
  printf 'source:%s\\n' "$*"
fi
`,
  );
  chmodSync(bun, 0o755);

  const uname = join(binDir, "uname");
  writeFileSync(
    uname,
    `#!/bin/bash
case "\${1:-}" in
  -s) printf '%s\\n' "\${FAKE_UNAME_S}" ;;
  -m) printf '%s\\n' "\${FAKE_UNAME_M}" ;;
  -sm) printf '%s %s\\n' "\${FAKE_UNAME_S}" "\${FAKE_UNAME_M}" ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(uname, 0o755);
  return { root, binDir };
}

/** Runs the launcher of `fixture` through Bash. */
function runLauncher(
  fixture: { root: string; binDir: string },
  uname: { system: string; machine: string },
  args: ReadonlyArray<string>,
  extraEnv?: Readonly<Record<string, string>>,
) {
  return spawnSync("bash", [join(fixture.root, "docks-kit"), ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: fixture.root,
      PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_UNAME_S: uname.system,
      FAKE_UNAME_M: uname.machine,
      ...extraEnv,
    },
  });
}

beforeAll(() => {
  const problem = stubFolderProblem(tmpdir(), currentHost);
  if (problem !== undefined) throw new Error(problem);
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!POSIX_LAUNCHER_APPLIES)(launcherSuiteLabel, () => {
  it.each([BUN_FLOOR, "1.10.0", "2.0.0", `${BUN_FLOOR}-canary.1+build`, "unparseable"])(
    "accepts Bun %s before installing checkout dependencies",
    (bunVersion) => {
      const fixture = launcherFixture("docks-kit-linux-x64", null, bunVersion, false);
      const result = runLauncher(fixture, { system: "Linux", machine: "x86_64" }, ["probe"]);

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("source:probe");
      expect(result.stderr).toContain("Installing CLI dependencies");
    },
  );

  it.each(["cold", "warm"])("rejects Bun below the floor on a %s checkout", (checkout) => {
    const warm = checkout === "warm";
    const fixture = launcherFixture("docks-kit-linux-x64", null, "1.3.14\r", warm);
    const stampPath = join(fixture.root, INSTALL_STAMP);
    if (warm) utimesSync(stampPath, 0, 0);

    const result = runLauncher(fixture, { system: "Linux", machine: "x86_64" }, ["probe"]);
    const stamp = existsSync(stampPath)
      ? { contents: readFileSync(stampPath, "utf8"), mtime: statSync(stampPath).mtimeMs }
      : null;

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `Bun 1.3.14 is below the required floor ${BUN_FLOOR} for this checkout`,
    );
    expect(result.stderr).not.toContain("lockfile");
    expect(result.stderr).toContain("If bun is not on PATH, add its directory first.");
    expect(result.stderr).toContain("Run: bun upgrade");
    expect(result.stderr).not.toContain("Installing CLI dependencies");
    expect(existsSync(join(fixture.root, "bun-install.log"))).toBe(false);
    expect(stamp).toEqual(warm ? { contents: "lock 1\n", mtime: 0 } : null);
  });

  it("compares installed Bun against the floor rather than the verified install pin", () => {
    const fixture = launcherFixture("docks-kit-linux-x64", null, BUN_FLOOR, false);
    const launcherPath = join(fixture.root, "docks-kit");
    const launcher = readFileSync(launcherPath, "utf8");
    const rewrittenLauncher = launcher.replace(/^BUN_PIN="[^"]*"$/m, 'BUN_PIN="9.0.0"');
    expect(rewrittenLauncher).toContain('BUN_PIN="9.0.0"');
    writeFileSync(launcherPath, rewrittenLauncher);

    const result = runLauncher(fixture, { system: "Linux", machine: "x86_64" }, ["probe"]);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("source:probe");
  });

  // docks-kit runs through Bun only, so a binary that an older checkout built
  // in cli/dist stays on disk and never runs (plan #195).
  it("runs the checkout source even when a version-matching binary in cli/dist is newer than every source file", () => {
    const fixture = launcherFixture("docks-kit-linux-x64", CURRENT_VERSION);
    const binary = join(fixture.root, "cli", "dist", "docks-kit-linux-x64");
    const planted = readFileSync(binary, "utf8");

    const result = runLauncher(fixture, { system: "Linux", machine: "x86_64" }, ["probe"]);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("source:probe");
    expect(result.stderr).toBe("");
    expect(readFileSync(binary, "utf8")).toBe(planted);
  });

  it.each([
    ["Darwin", "x86_64"],
    ["MINGW64_NT-10.0-19045", "x86_64"],
    ["Linux", "i686"],
    ["FreeBSD", "x86_64"],
  ])("rejects unsupported %s-%s before the Bun source fallback", (system, machine) => {
    const fixture = launcherFixture("docks-kit-linux-x64", CURRENT_VERSION);
    const result = runLauncher(fixture, { system, machine }, ["probe"]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      `[docks-kit] unsupported host ${system}-${machine}; docks-kit supports Linux on x64 and arm64, macOS on arm64, and Windows on x64 - on Windows run docks-kit.ps1 instead.`,
    );
  });

  it("refreshes the dependencies with the frozen lock when the install stamp is missing or stale", () => {
    const fixture = launcherFixture("docks-kit-linux-x64", null);
    const stampPath = join(fixture.root, INSTALL_STAMP);
    rmSync(stampPath);
    const launch = () => {
      const result = runLauncher(fixture, { system: "Linux", machine: "x86_64" }, ["probe"]);
      return {
        status: result.status,
        stdout: result.stdout,
        installed: result.stderr.includes("Installing CLI dependencies"),
        stamp: existsSync(stampPath) ? readFileSync(stampPath, "utf8") : null,
      };
    };
    const runs = [launch(), launch()];
    writeFileSync(join(fixture.root, "bun.lock"), "lock 2\n");
    runs.push(launch());
    // A checkout restores the stamped lock during the install of another one: the run stops
    // before the source and leaves no stamp, so the next run installs again.
    writeFileSync(join(fixture.root, "bun.lock"), "lock 3\n");
    writeFileSync(join(fixture.root, "rewrite-lock"), "lock 2\n");
    runs.push(launch());
    rmSync(join(fixture.root, "rewrite-lock"));
    runs.push(launch());
    // A failed install ends with the install status, runs no source, and leaves no stamp.
    writeFileSync(join(fixture.root, "fail-install"), "");
    writeFileSync(join(fixture.root, "bun.lock"), "lock 3\n");
    runs.push(launch());

    expect(runs).toEqual([
      { status: 0, stdout: "source:probe\n", installed: true, stamp: "lock 1\n" },
      { status: 0, stdout: "source:probe\n", installed: false, stamp: "lock 1\n" },
      { status: 0, stdout: "source:probe\n", installed: true, stamp: "lock 2\n" },
      { status: 1, stdout: "", installed: true, stamp: null },
      { status: 0, stdout: "source:probe\n", installed: true, stamp: "lock 2\n" },
      { status: 7, stdout: "", installed: true, stamp: null },
    ]);
    expect(readFileSync(join(fixture.root, "bun-install.log"), "utf8")).toBe(
      "install --frozen-lockfile\n".repeat(4),
    );
  });

  it("creates the lockfile snapshot inside node_modules and cleans it up across outcomes", () => {
    const fixture = launcherFixture("docks-kit-linux-x64", null, BUN_FLOOR, false);
    const nodeModules = join(fixture.root, "node_modules");
    const stampPath = join(fixture.root, INSTALL_STAMP);
    const snapshotRecord = join(fixture.root, "seen-snapshots.log");
    const bun = join(fixture.binDir, "bun");
    writeFileSync(
      bun,
      `#!/bin/bash
if [[ "\${1:-}" == "--version" ]]; then
  printf '%s\\n' '${BUN_FLOOR}'
elif [[ "\${1:-}" == "install" ]]; then
  for f in node_modules/.docks-kit-bun.lock.*; do
    [[ -e "$f" ]] && printf '%s\\n' "$f" >> '${snapshotRecord}'
  done
  if [[ -e fail-install ]]; then exit 7; fi
  mkdir -p node_modules/effect
  if [[ -e rewrite-lock ]]; then cp rewrite-lock bun.lock; fi
else
  shift
  printf 'source:%s\\n' "$*"
fi
`,
    );
    chmodSync(bun, 0o755);
    const extraEnv = { TMPDIR: join(fixture.root, "nonexistent-tmpdir") };
    const leftoverSnapshots = () =>
      readdirSync(nodeModules).filter((name) => name.startsWith(".docks-kit-bun.lock."));

    expect(existsSync(nodeModules)).toBe(false);
    const cold = runLauncher(fixture, { system: "Linux", machine: "x86_64" }, ["probe"], extraEnv);
    expect(cold.status, cold.stderr).toBe(0);
    expect(cold.stdout.trim()).toBe("source:probe");
    expect(readFileSync(stampPath, "utf8")).toBe("lock 1\n");
    expect(leftoverSnapshots()).toEqual([]);

    const recorded = readFileSync(snapshotRecord, "utf8").trim().split("\n");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatch(/^node_modules\/\.docks-kit-bun\.lock\..+$/);

    writeFileSync(join(fixture.root, "bun.lock"), "lock 2\n");
    writeFileSync(join(fixture.root, "rewrite-lock"), "lock 1\n");
    const rewritten = runLauncher(
      fixture,
      { system: "Linux", machine: "x86_64" },
      ["probe"],
      extraEnv,
    );
    expect(rewritten.status).toBe(1);
    expect(existsSync(stampPath)).toBe(false);
    expect(leftoverSnapshots()).toEqual([]);

    rmSync(join(fixture.root, "rewrite-lock"));
    writeFileSync(join(fixture.root, "fail-install"), "");
    const failed = runLauncher(
      fixture,
      { system: "Linux", machine: "x86_64" },
      ["probe"],
      extraEnv,
    );
    expect(failed.status).toBe(7);
    expect(existsSync(stampPath)).toBe(false);
    expect(leftoverSnapshots()).toEqual([]);
  });

  it("prints captured bootstrap stderr when Bun download fails", () => {
    const root = mkdtempSync(join(tmpdir(), "docks-launcher-bootstrap-"));
    roots.push(root);
    const binDir = join(root, "test-bin");
    mkdirSync(binDir, { recursive: true });
    for (const command of ["bash", "mktemp", "rm"]) {
      const target = ["/bin", "/usr/bin", "/usr/local/bin"]
        .map((dir) => join(dir, command))
        .find((candidate) => existsSync(candidate));
      if (target === undefined) throw new Error(`required system command not found: ${command}`);
      symlinkSync(target, join(binDir, command));
    }
    cpSync(join(REPO_DIR, "docks-kit"), join(root, "docks-kit"));
    chmodSync(join(root, "docks-kit"), 0o755);
    writeFileSync(
      join(binDir, "uname"),
      `#!/bin/bash\ncase "\${1:-}" in\n  -sm) printf 'Linux x86_64\\n' ;;\n  *) exit 2 ;;\nesac\n`,
    );
    chmodSync(join(binDir, "uname"), 0o755);
    writeFileSync(
      join(binDir, "curl"),
      "#!/bin/bash\necho 'curl: (22) failed download' >&2\nexit 22\n",
    );
    chmodSync(join(binDir, "curl"), 0o755);

    const result = spawnSync("/bin/bash", [join(root, "docks-kit"), "--version"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: root,
        BUN_INSTALL: join(root, ".bun"),
        PATH: binDir,
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("curl: (22) failed download");
    expect(result.stderr).toContain("Bun install failed");
  });

  it("succeeds when the Bun installer installs Bun and exits nonzero", () => {
    const root = mkdtempSync(join(tmpdir(), "docks-launcher-bootstrap-ok-"));
    roots.push(root);
    const binDir = join(root, "test-bin");
    const bunDir = join(root, ".bun", "bin");
    const bun = join(bunDir, "bun");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(root, "cli", "src"), { recursive: true });
    mkdirSync(join(root, "node_modules", "effect"), { recursive: true });
    writeFileSync(join(root, "bun.lock"), "lock 1\n");
    cpSync(join(root, "bun.lock"), join(root, INSTALL_STAMP));
    writeFileSync(join(root, "cli", "src", "main.ts"), "");
    for (const command of ["bash", "cat", "chmod", "cmp", "cp", "mkdir", "mktemp", "rm"]) {
      const target = ["/bin", "/usr/bin", "/usr/local/bin"]
        .map((dir) => join(dir, command))
        .find((candidate) => existsSync(candidate));
      if (target === undefined) throw new Error(`required system command not found: ${command}`);
      symlinkSync(target, join(binDir, command));
    }
    cpSync(join(REPO_DIR, "docks-kit"), join(root, "docks-kit"));
    chmodSync(join(root, "docks-kit"), 0o755);
    writeFileSync(
      join(binDir, "uname"),
      `#!/bin/bash\ncase "\${1:-}" in\n  -sm) printf 'Linux x86_64\\n' ;;\n  *) exit 2 ;;\nesac\n`,
    );
    chmodSync(join(binDir, "uname"), 0o755);
    const downloadedInstaller = join(root, "downloaded-bun-install.sh");
    writeFileSync(
      downloadedInstaller,
      `#!/bin/bash
mkdir -p '${bunDir}'
cat > '${bun}' <<'BUN'
#!/bin/bash
if [[ "\${1:-}" == "--version" ]]; then
  printf '%s\\n' '${BUN_FLOOR}'
else
  shift
  printf 'source:%s\\n' "$*"
fi
BUN
chmod +x '${bun}'
echo 'non-fatal installer warning' >&2
exit 1
`,
    );
    writeFileSync(
      join(binDir, "curl"),
      `#!/bin/bash
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then
    shift
    out="$1"
    break
  fi
  shift
done
[[ -n "$out" ]] || exit 2
cp '${downloadedInstaller}' "$out"
`,
    );
    chmodSync(join(binDir, "curl"), 0o755);

    const result = spawnSync("/bin/bash", [join(root, "docks-kit"), "probe"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: root,
        BUN_INSTALL: join(root, ".bun"),
        PATH: binDir,
      },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:probe");
    expect(result.stderr).not.toContain("non-fatal installer warning");
  });
});
