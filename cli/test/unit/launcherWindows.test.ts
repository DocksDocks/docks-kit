import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { hostOs } from "../../src/runtime/os";
import { childEnv, removeTree, stubFolderProblem } from "../lib/goldenResources";
import { floorVersion } from "../lib/toolchainManifest";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
/** The copy of `bun.lock` that the launcher writes after a successful install. */
const INSTALL_STAMP = join("node_modules", ".docks-kit-bun.lock");
const INITIAL_LOCK = "lock 1\n";
const OLD_BUN = "1.3.14";
const BUN_FLOOR = floorVersion("bun");
const roots: Array<string> = [];
const WINDOWS_LAUNCHER_APPLIES = hostOs().id === "windows";
const HOSTED_WINDOWS = WINDOWS_LAUNCHER_APPLIES && process.env["GITHUB_ACTIONS"] === "true";
const pwshProbe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
  encoding: "utf8",
});
const pwshExecutable = pwshProbe.status === 0 ? "pwsh" : null;
const launcherSuiteLabel = !WINDOWS_LAUNCHER_APPLIES
  ? "checkout PowerShell launcher source launch (skipped: docks-kit.ps1 is a Windows artifact and does not apply to this host)"
  : pwshExecutable === null
    ? "checkout PowerShell launcher source launch (skipped: docks-kit.ps1 requires a resolvable pwsh interpreter)"
    : "checkout PowerShell launcher source launch";

interface LauncherFixture {
  readonly root: string;
  readonly binDir: string;
}

function checkoutFixture(state: "warm" | "cold"): LauncherFixture {
  const root = mkdtempSync(join(tmpdir(), "docks-launcher-windows-"));
  roots.push(root);
  const binDir = join(root, "test-bin");
  mkdirSync(binDir);
  copyFileSync(join(REPO_DIR, "docks-kit.ps1"), join(root, "docks-kit.ps1"));
  writeFileSync(join(root, "bun.lock"), INITIAL_LOCK);
  if (state === "warm") {
    mkdirSync(join(root, "node_modules", "effect"), { recursive: true });
    copyFileSync(join(root, "bun.lock"), join(root, INSTALL_STAMP));
  }
  return { root, binDir };
}

function writeOldBun(binDir: string): void {
  if (WINDOWS_LAUNCHER_APPLIES) {
    writeFileSync(
      join(binDir, "bun.cmd"),
      [
        "@echo off",
        'if "%~1"=="--version" (',
        `  echo ${OLD_BUN}`,
        "  exit /b 0",
        ")",
        "echo unexpected Bun command >&2",
        "echo invoked > unexpected-bun",
        "exit /b 97",
        "",
      ].join("\r\n"),
    );
  } else {
    writeFileSync(
      join(binDir, "bun"),
      `#!/bin/sh
if [ "$1" = --version ]; then echo ${OLD_BUN}; exit 0; fi
echo "unexpected Bun command" >&2
echo invoked > unexpected-bun
exit 97
`,
      { mode: 0o755 },
    );
  }
}

function launcherFixture(options: {
  readonly binaryName: string;
  readonly checkoutVersion: string | number;
  readonly binary: "bun";
}): LauncherFixture {
  const { root, binDir } = checkoutFixture("warm");
  const distDir = join(root, "cli", "dist");
  mkdirSync(distDir, { recursive: true });
  mkdirSync(join(root, "cli", "src"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ version: options.checkoutVersion }, null, 2)}\n`,
  );
  // The fake bun below is a copy of whatever interpreter runs this suite, which
  // on Windows is Node (the `vitest` bin shim is a `.cmd` that calls `node`), so
  // the fake source must use the argv both runtimes define.
  writeFileSync(
    join(root, "cli", "src", "main.ts"),
    'console.log(`source:${process.argv.slice(2).join(" ")}`)\n',
  );
  copyFileSync(process.execPath, join(binDir, "bun.exe"));
  // The fake bun runs `install --frozen-lockfile` as the script `install` in the checkout, so this CommonJS file acts
  // as the install: it logs its arguments and creates the folder that a real install creates.
  writeFileSync(
    join(root, "install"),
    [
      'const fs = require("node:fs");',
      'if (fs.existsSync("fail-install")) process.exit(7);',
      'fs.appendFileSync("bun-install.log", `${["install", ...process.argv.slice(2)].join(" ")}\\n`);',
      'fs.mkdirSync("node_modules/effect", { recursive: true });',
      'if (fs.existsSync("rewrite-lock")) fs.copyFileSync("rewrite-lock", "bun.lock");',
      "",
    ].join("\n"),
  );

  // A leftover binary that an older checkout built in cli/dist: a copy of the
  // test interpreter, stamped as just built, so it is newer than every fixture
  // source and would win any freshness check.
  const binaryPath = join(distDir, options.binaryName);
  copyFileSync(process.execPath, binaryPath);
  const built = new Date();
  utimesSync(binaryPath, built, built);

  return { root, binDir };
}

function runLauncher(
  fixture: LauncherFixture,
  architecture: { readonly native: string; readonly wow64?: string },
  args: ReadonlyArray<string>,
  options?: {
    readonly prelude?: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
  },
) {
  if (pwshExecutable === null)
    throw new Error("docks-kit.ps1 requires a resolvable pwsh interpreter");
  const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  // Assign the two architecture variables inside the session rather than in the
  // spawn environment: the case under test owns them, and an in-session
  // assignment cannot be dropped or overridden by however the host merges an
  // environment block. `exit $LASTEXITCODE` forwards the launcher's own status.
  const command = [
    `$env:PATH=${literal(fixture.binDir)}`,
    "function Invoke-WebRequest { throw 'unexpected download' }",
    `$env:PROCESSOR_ARCHITECTURE=${literal(architecture.native)}`,
    `$env:PROCESSOR_ARCHITEW6432=${literal(architecture.wow64 ?? "")}`,
    ...(options?.prelude ?? []),
    `& ${[join(fixture.root, "docks-kit.ps1"), ...args].map(literal).join(" ")}`,
    "exit $LASTEXITCODE",
  ].join("; ");
  return spawnSync(
    pwshExecutable,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    {
      cwd: fixture.root,
      encoding: "utf8",
      env: childEnv({
        HOME: fixture.root,
        USERPROFILE: fixture.root,
        BUN_INSTALL: join(fixture.root, ".bun"),
        ...options?.env,
      }),
    },
  );
}

beforeAll(() => {
  const problem = stubFolderProblem(tmpdir(), hostOs().id);
  if (problem !== undefined) throw new Error(problem);
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    const problem = removeTree(root);
    if (problem !== undefined) throw new Error(problem);
  }
});

describe.skipIf(pwshExecutable === null && !HOSTED_WINDOWS)("PowerShell floor", () => {
  it.each(["warm", "cold"] as const)("rejects old Bun on a %s checkout", (state) => {
    const fixture = checkoutFixture(state);
    writeOldBun(fixture.binDir);
    const stampPath = join(fixture.root, INSTALL_STAMP);

    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"]);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `Bun ${OLD_BUN} is below the required floor ${BUN_FLOOR} for this checkout`,
    );
    expect(result.stderr).not.toContain("lockfile");
    expect(result.stderr).toContain("If bun is not on PATH, add its directory first.");
    expect(result.stderr).toContain("Run: bun upgrade");
    expect(result.stderr).not.toContain("Installing CLI dependencies");
    expect(existsSync(join(fixture.root, "unexpected-bun"))).toBe(false);
    const stamp = existsSync(stampPath) ? readFileSync(stampPath, "utf8") : null;
    expect(stamp).toBe(state === "warm" ? INITIAL_LOCK : null);
  });
});

describe.skipIf(!WINDOWS_LAUNCHER_APPLIES || pwshExecutable === null)(launcherSuiteLabel, () => {
  // docks-kit runs through Bun only, so a binary that an older checkout built
  // in cli/dist stays on disk and never runs (plan #195).
  it("runs the checkout source on AMD64 even when a version-matching binary in cli/dist is newer than every source file", () => {
    const runtimeVersion = spawnSync(process.execPath, ["--version"], {
      encoding: "utf8",
    }).stdout.trim();
    const fixture = launcherFixture({
      binaryName: "docks-kit-windows-x64.exe",
      checkoutVersion: runtimeVersion,
      binary: "bun",
    });
    const binary = join(fixture.root, "cli", "dist", "docks-kit-windows-x64.exe");
    const planted = readFileSync(binary);
    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:probe");
    expect(result.stderr).toBe("");
    expect(readFileSync(binary).equals(planted)).toBe(true);
  });

  // A 32-bit shell on an x64 host reports x86 in PROCESSOR_ARCHITECTURE and the
  // native AMD64 in PROCESSOR_ARCHITEW6432; the launcher must read the second.
  it("accepts an x86 process on an AMD64 host (WOW64) and runs the checkout source", () => {
    const fixture = launcherFixture({
      binaryName: "docks-kit-windows-x64.exe",
      checkoutVersion: "checkout-version",
      binary: "bun",
    });
    const result = runLauncher(fixture, { native: "x86", wow64: "AMD64" }, ["probe"]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:probe");
    expect(result.stderr).toBe("");
  });

  it.each([
    ["ARM64", "Windows-ARM64"],
    ["x86", "Windows-x86"],
  ])(
    "rejects the injected %s processor architecture before the Bun source fallback",
    (native, hostName) => {
      const fixture = launcherFixture({
        binaryName: "docks-kit-windows-x64.exe",
        checkoutVersion: "checkout-version",
        binary: "bun",
      });
      const result = runLauncher(fixture, { native }, ["probe"]);

      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `[docks-kit] unsupported host ${hostName}; docks-kit supports Linux on x64 and arm64, macOS on arm64, and Windows on x64.`,
      );
    },
  );

  it("refreshes the dependencies with the frozen lock when the install stamp is missing or stale", () => {
    const fixture = launcherFixture({
      binaryName: "docks-kit-windows-x64.exe",
      checkoutVersion: "checkout-version",
      binary: "bun",
    });
    const stampPath = join(fixture.root, INSTALL_STAMP);
    rmSync(stampPath);
    const launch = () => {
      const result = runLauncher(fixture, { native: "AMD64" }, ["probe"]);
      return {
        status: result.status,
        stdout: result.stdout.trim(),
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
      { status: 0, stdout: "source:probe", installed: true, stamp: "lock 1\n" },
      { status: 0, stdout: "source:probe", installed: false, stamp: "lock 1\n" },
      { status: 0, stdout: "source:probe", installed: true, stamp: "lock 2\n" },
      { status: 1, stdout: "", installed: true, stamp: null },
      { status: 0, stdout: "source:probe", installed: true, stamp: "lock 2\n" },
      { status: 7, stdout: "", installed: true, stamp: null },
    ]);
    expect(readFileSync(join(fixture.root, "bun-install.log"), "utf8")).toBe(
      "install --frozen-lockfile\n".repeat(4),
    );
    expect(
      readdirSync(join(fixture.root, "node_modules")).filter((name) =>
        name.startsWith(".docks-kit-bun.lock."),
      ),
    ).toEqual([]);
  });

  it("prints captured download error and removes temp files when Bun bootstrap download fails", () => {
    const fixture = checkoutFixture("cold");
    const tempDir = join(fixture.root, "tmp");
    mkdirSync(tempDir);

    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"], {
      prelude: ["function Invoke-WebRequest { throw 'simulated download failure' }"],
      env: { TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("simulated download failure");
    expect(result.stderr).toContain("[docks-kit] Bun install failed.");
    expect(readdirSync(tempDir).filter((name) => name.startsWith("bun-install-"))).toEqual([]);
  });

  it("prints captured installer output and removes temp files when Bun bootstrap installer fails", () => {
    const fixture = checkoutFixture("cold");
    const tempDir = join(fixture.root, "tmp");
    mkdirSync(tempDir);

    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"], {
      prelude: [
        "function Invoke-WebRequest([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing) { Set-Content -LiteralPath $OutFile -Value '' }",
        "function powershell.exe { Write-Error 'simulated installer stderr'; Write-Output 'simulated installer output' }",
      ],
      env: { TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("simulated installer stderr");
    expect(result.stderr).toContain("simulated installer output");
    expect(result.stderr).toContain("[docks-kit] Bun install failed.");
    expect(readdirSync(tempDir).filter((name) => name.startsWith("bun-install-"))).toEqual([]);
  });

  it("fails with a clear [docks-kit] error before reading when bun.lock is missing", () => {
    const fixture = launcherFixture({
      binaryName: "docks-kit-windows-x64.exe",
      checkoutVersion: "checkout-version",
      binary: "bun",
    });
    rmSync(join(fixture.root, "bun.lock"));

    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("[docks-kit] Missing lockfile");
    expect(result.stderr).not.toContain("Installing CLI dependencies");
    expect(existsSync(join(fixture.root, "bun-install.log"))).toBe(false);
  });

  it("fails with a clear [docks-kit] error when the install stamp path is a directory", () => {
    const fixture = launcherFixture({
      binaryName: "docks-kit-windows-x64.exe",
      checkoutVersion: "checkout-version",
      binary: "bun",
    });
    const stampPath = join(fixture.root, INSTALL_STAMP);
    rmSync(stampPath);
    mkdirSync(stampPath);

    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("[docks-kit]");
    expect(result.stderr).toContain("directory");
    expect(readdirSync(stampPath)).toEqual([]);
    expect(
      readdirSync(join(fixture.root, "node_modules")).filter((name) =>
        name.startsWith(".docks-kit-bun.lock."),
      ),
    ).toEqual([]);
  });

  it("cleans up the temporary stamp file in node_modules if atomic rename fails", () => {
    const fixture = launcherFixture({
      binaryName: "docks-kit-windows-x64.exe",
      checkoutVersion: "checkout-version",
      binary: "bun",
    });
    const stampPath = join(fixture.root, INSTALL_STAMP);
    rmSync(stampPath);

    const result = runLauncher(fixture, { native: "AMD64" }, ["probe"], {
      prelude: [
        "function Test-Path { param([string]$LiteralPath, [string]$PathType); if ($PathType -eq 'Leaf' -and $LiteralPath.EndsWith('\\node_modules\\.docks-kit-bun.lock', [StringComparison]::OrdinalIgnoreCase)) { $dir = Split-Path -Parent $LiteralPath; if (@(Get-ChildItem -LiteralPath $dir -Filter '.docks-kit-bun.lock.*.tmp' -Force -ErrorAction SilentlyContinue).Count -gt 0) { [IO.File]::WriteAllText($LiteralPath, 'concurrent'); return $false } }; return (Microsoft.PowerShell.Management\\Test-Path @PSBoundParameters) }",
      ],
    });

    expect(result.status).not.toBe(0);
    expect(readFileSync(stampPath, "utf8")).toBe("concurrent");
    expect(
      readdirSync(join(fixture.root, "node_modules")).filter((name) =>
        name.startsWith(".docks-kit-bun.lock."),
      ),
    ).toEqual([]);
  });
});
