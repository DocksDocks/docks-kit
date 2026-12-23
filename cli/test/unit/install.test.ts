import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { hostOs } from "../../src/runtime/os/index";
import { childEnv, stubFolderProblem } from "../lib/goldenResources";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { floorVersion, verifiedVersion } from "../lib/toolchainManifest";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const roots: Array<string> = [];
const currentHost = hostOs().id;
const INSTALL_SH_APPLIES = currentHost === "linux" || currentHost === "darwin";
const installExecutionSuiteLabel = INSTALL_SH_APPLIES
  ? "install.sh execution"
  : "install.sh execution (skipped: install.sh is a POSIX artifact and does not apply to this host)";
const INSTALL_PS1_APPLIES = currentHost === "windows";
const pwshProbe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
  encoding: "utf8",
});
const pwshExecutable = pwshProbe.status === 0 ? "pwsh" : null;
const hostedWindows = INSTALL_PS1_APPLIES && process.env.GITHUB_ACTIONS === "true";
const skipWindowsInstaller = !INSTALL_PS1_APPLIES || pwshExecutable === null;
const powershellExecutionSuiteLabel = !INSTALL_PS1_APPLIES
  ? "install.ps1 execution (skipped: install.ps1 is a Windows artifact and does not apply to this host)"
  : pwshExecutable === null
    ? "install.ps1 execution (skipped: install.ps1 requires a resolvable pwsh interpreter)"
    : "install.ps1 execution";
const MATRIX_SENTENCE =
  "docks-kit supports Linux on x64 and arm64, macOS on arm64, and Windows on x64.";
const powershellLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/**
 * Resolve a coreutil to its real path. macOS ships `mktemp` in /usr/bin, not
 * /bin, so a hardcoded `/bin/<cmd>` symlink dangles and empties the fixture PATH.
 */
function systemCommand(name: string): string {
  for (const dir of ["/bin", "/usr/bin", "/usr/local/bin"]) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`required system command not found: ${name}`);
}

const VERIFIED_BUN = verifiedVersion("bun");
const BUN_FLOOR = floorVersion("bun");

type GlobalBinMode = "ok" | "missing" | "failure";

function installerFixture(options: {
  readonly bunInLocalBin?: boolean;
  readonly globalBinMode?: GlobalBinMode;
  readonly bunVersion?: string;
  readonly kitVersionExit?: number;
  readonly shadowKit?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), "docks-install-"));
  roots.push(root);
  const fakeBin = join(root, "test-bin");
  const localBin = join(root, ".local", "bin");
  const globalBin = join(root, "global-bin");
  const bunLog = join(root, "bun-argv.log");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(localBin, { recursive: true });
  mkdirSync(globalBin, { recursive: true });

  const bun = options.bunInLocalBin ? join(localBin, "bun") : join(fakeBin, "bun");
  writeFileSync(
    bun,
    `#!/bin/bash
printf '%s\\n' "$*" >> '${bunLog}'
case "\${1:-}" in
  add) exit 0 ;;
  pm)
    case "\${FAKE_GLOBAL_BIN_MODE:-ok}" in
      failure) exit 19 ;;
      *) printf '%s\\n' '${globalBin}' ;;
    esac
    ;;
  --version) printf '%s\\n' '${options.bunVersion ?? BUN_FLOOR}' ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(bun, 0o755);

  if ((options.globalBinMode ?? "ok") === "ok") {
    const cli = join(globalBin, "docks-kit");
    const exitCode = options.kitVersionExit ?? 0;
    const failureStderr = exitCode === 0 ? "" : "echo 'launcher probe boom' >&2\n";
    writeFileSync(cli, `#!/bin/bash\n${failureStderr}printf '%s\\n' docks-kit\nexit ${exitCode}\n`);
    chmodSync(cli, 0o755);
  }

  let shadowPath: string | undefined;
  if (options.shadowKit) {
    shadowPath = join(fakeBin, "docks-kit");
    writeFileSync(shadowPath, "#!/bin/bash\necho shadow\n");
    chmodSync(shadowPath, 0o755);
  }

  const installer = join(root, "install.sh");
  writeFileSync(installer, readFileSync(join(REPO_DIR, "install.sh")));
  chmodSync(installer, 0o755);

  const pathEntries = options.bunInLocalBin
    ? [localBin, fakeBin, "/usr/bin", "/bin"]
    : [fakeBin, "/usr/bin", "/bin"];
  const path = pathEntries.join(delimiter);
  const result = spawnSync("/bin/bash", [installer], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: root,
      PATH: path,
      // find_bun probes $BUN_INSTALL before $HOME/.bun; a developer's real
      // export would otherwise resolve outside the sandbox.
      BUN_INSTALL: join(root, ".bun"),
      FAKE_GLOBAL_BIN_MODE: options.globalBinMode ?? "ok",
    },
  });
  return { root, localBin, bunLog, shadowPath, result };
}

/**
 * Run install.sh with Bun absent, so the installer takes its bootstrap branch.
 * The curl stub serves a fake Bun installer. The curl stub and the Bun that the
 * fake installer creates record their arguments, so a case can prove which of
 * them ran. The uname stub reports the host that the case names.
 */
function bootstrapInstallerRun(host: { readonly system: string; readonly machine: string }) {
  const root = mkdtempSync(join(tmpdir(), "docks-install-bootstrap-"));
  roots.push(root);
  const fakeBin = join(root, "test-bin");
  const globalBin = join(root, "global-bin");
  const bunDir = join(root, ".bun", "bin");
  const bun = join(bunDir, "bun");
  const recordedArgument = join(root, "bun-installer-argument");
  const curlLog = join(root, "curl-argv.log");
  const bunLog = join(root, "bun-argv.log");
  const downloadedInstaller = join(root, "downloaded-bun-install.sh");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(globalBin, { recursive: true });
  for (const command of ["bash", "cat", "chmod", "cp", "ln", "mkdir", "mktemp", "rm"]) {
    symlinkSync(systemCommand(command), join(fakeBin, command));
  }

  const uname = join(fakeBin, "uname");
  writeFileSync(
    uname,
    `#!/bin/bash
case "\${1:-}" in
  -s) printf '%s\\n' '${host.system}' ;;
  -m) printf '%s\\n' '${host.machine}' ;;
  -sm) printf '%s %s\\n' '${host.system}' '${host.machine}' ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(uname, 0o755);

  const cli = join(globalBin, "docks-kit");
  writeFileSync(cli, "#!/bin/bash\nprintf '%s\\n' docks-kit\n");
  chmodSync(cli, 0o755);
  writeFileSync(
    downloadedInstaller,
    `#!/bin/bash
printf '%s\\n' "\${1:-}" > '${recordedArgument}'
mkdir -p '${bunDir}'
cat > '${bun}' <<'BUN'
#!/bin/bash
printf '%s\\n' "$*" >> '${bunLog}'
case "\${1:-}" in
  add) exit 0 ;;
  pm) printf '%s\\n' '${globalBin}' ;;
  --version) printf '%s\\n' '${VERIFIED_BUN}' ;;
  *) exit 2 ;;
esac
BUN
chmod +x '${bun}'
`,
  );

  const curl = join(fakeBin, "curl");
  writeFileSync(
    curl,
    `#!/bin/bash
printf '%s\\n' "$*" >> '${curlLog}'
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
  chmodSync(curl, 0o755);

  const installer = join(root, "install.sh");
  writeFileSync(installer, readFileSync(join(REPO_DIR, "install.sh")));
  const result = spawnSync("/bin/bash", [installer], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: root,
      PATH: fakeBin,
      // This fixture deliberately keeps Bun off PATH so the bootstrap branch
      // runs; without pinning BUN_INSTALL, find_bun would resolve a real
      // developer install and skip the pinned installer entirely.
      BUN_INSTALL: join(root, ".bun"),
    },
  });
  return { result, recordedArgument, curlLog, bunLog };
}

beforeAll(() => {
  const problem = stubFolderProblem(tmpdir(), currentHost);
  if (problem !== undefined) throw new Error(problem);
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.skipIf(pwshExecutable === null && !hostedWindows)(
  "PowerShell bootstrap passes the verified version to the installer",
  () => {
    if (pwshExecutable === null)
      throw new Error("Hosted Windows requires pwsh to exercise install.ps1");
    const root = mkdtempSync(join(tmpdir(), "docks-install-ps-bootstrap-"));
    roots.push(root);
    const emptyBin = join(root, "test-bin");
    const tempDir = join(root, "tmp");
    const bunInstall = join(root, ".bun");
    const recordedArgument = join(root, "bun-installer-argument");
    mkdirSync(emptyBin);
    mkdirSync(tempDir);
    writeFileSync(recordedArgument, "");

    const command = [
      `$env:PATH=${powershellLiteral(emptyBin)}`,
      "$env:PROCESSOR_ARCHITECTURE='AMD64'",
      "$env:PROCESSOR_ARCHITEW6432=''",
      "$downloads = @{}",
      `function Invoke-WebRequest([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing) {
        $downloads[$OutFile] = $Uri
      }`,
      `function powershell.exe {
        $file = [Array]::IndexOf($args, '-File')
        $version = [Array]::IndexOf($args, '-Version')
        if ($file -ge 0 -and $downloads.ContainsKey($args[$file + 1]) -and $version -gt ($file + 1)) {
          [IO.File]::AppendAllText(${powershellLiteral(recordedArgument)}, $args[$version + 1])
        }
        throw 'Stop before installing Bun'
      }`,
      `& ${powershellLiteral(join(REPO_DIR, "install.ps1"))}`,
      "exit $LASTEXITCODE",
    ].join("\n");
    const result = spawnSync(
      pwshExecutable,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      {
        cwd: root,
        encoding: "utf8",
        env: childEnv({
          HOME: root,
          USERPROFILE: root,
          BUN_INSTALL: bunInstall,
          TEMP: tempDir,
          TMP: tempDir,
          TMPDIR: tempDir,
        }),
      },
    );

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Stop before installing Bun");
    expect(result.stderr).toContain("[err] Bun install failed. Install manually: https://bun.sh");
    expect(readFileSync(recordedArgument, "utf8")).toBe(VERIFIED_BUN);
    expect(result.stderr).not.toContain("Installing docks-kit via bun");
    expect(existsSync(join(bunInstall, "bin", "bun.exe"))).toBe(false);
    expect(readdirSync(tempDir).filter((name) => name.startsWith("bun-install-"))).toEqual([]);
  },
);

describe("global installer completion", () => {
  describe.skipIf(!INSTALL_SH_APPLIES)(installExecutionSuiteLabel, () => {
    it("prints the required PATH export instead of an unusable Next command", () => {
      const { root, result } = installerFixture({});

      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`export PATH="${root}/.local/bin:$PATH"`);
      expect(result.stderr).not.toContain("docks-kit ready");
      expect(result.stderr).not.toContain("Next:");
    });

    it("passes the generated verified tag to the Bun installer on a supported host", () => {
      const { result, recordedArgument, bunLog } = bootstrapInstallerRun({
        system: "Linux",
        machine: "x86_64",
      });

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(recordedArgument, "utf8").trim()).toBe(`bun-v${VERIFIED_BUN}`);
      expect(readFileSync(bunLog, "utf8")).toContain("add -g --no-cache docks-kit@latest");
    });

    it("rejects Darwin-x86_64 before it downloads Bun or runs bun add", () => {
      const { result, curlLog, bunLog } = bootstrapInstallerRun({
        system: "Darwin",
        machine: "x86_64",
      });

      expect(result.status).toBe(1);
      expect(stripVTControlCharacters(result.stderr)).toContain(
        `[err] unsupported host Darwin-x86_64; ${MATRIX_SENTENCE}`,
      );
      expect(result.stderr).not.toContain("docks-kit.ps1");
      expect(existsSync(curlLog), "curl ran").toBe(false);
      expect(existsSync(bunLog), "bun ran").toBe(false);
    });

    it("keeps a reinstall usable when Bun already is the link destination", () => {
      const { localBin, result } = installerFixture({ bunInLocalBin: true });

      expect(result.status).toBe(0);
      expect(existsSync(join(localBin, "bun"))).toBe(true);
      expect(existsSync(join(localBin, "docks-kit"))).toBe(true);
      expect(result.stderr).toContain("docks-kit ready");
      expect(result.stderr).toContain("Next: docks-kit sync");
    });

    it.each([
      ["fails", "failure"],
      ["does not contain docks-kit", "missing"],
    ] as const)("exits nonzero when global-bin discovery %s", (_label, globalBinMode) => {
      const { result } = installerFixture({ globalBinMode });

      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toContain("docks-kit ready");
      expect(result.stderr).not.toContain("Next:");
    });

    it("rejects Bun below the floor before running bun add", () => {
      const { bunLog, result } = installerFixture({ bunVersion: "1.3.14" });

      expect(result.status).toBe(1);
      expect(stripVTControlCharacters(result.stderr)).toContain(
        `Bun 1.3.14 is below the required floor ${BUN_FLOOR}`,
      );
      expect(readFileSync(bunLog, "utf8")).not.toContain("add -g");
    });

    it("exits nonzero when the installed docks-kit --version probe fails", () => {
      const { result } = installerFixture({ kitVersionExit: 9 });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("launcher probe boom");
      expect(stripVTControlCharacters(result.stderr)).toContain("did not run");
      expect(result.stderr).not.toContain("docks-kit ready");
    });

    it("verifies a #!/usr/bin/env bun launcher when Bun is installed off PATH", () => {
      const root = mkdtempSync(join(tmpdir(), "docks-install-env-bun-"));
      roots.push(root);
      const fakeBin = join(root, "test-bin");
      const globalBin = join(root, "global-bin");
      const bunDir = join(root, ".bun", "bin");
      const bun = join(bunDir, "bun");
      const downloadedInstaller = join(root, "downloaded-bun-install.sh");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(globalBin, { recursive: true });
      for (const command of ["bash", "cat", "chmod", "cp", "ln", "mkdir", "mktemp", "rm"]) {
        symlinkSync(systemCommand(command), join(fakeBin, command));
      }
      writeFileSync(
        join(fakeBin, "uname"),
        "#!/bin/bash\ncase \"${1:-}\" in\n  -sm) printf 'Linux x86_64\\n' ;;\n  *) exit 2 ;;\nesac\n",
      );
      chmodSync(join(fakeBin, "uname"), 0o755);
      writeFileSync(join(globalBin, "docks-kit"), "#!/usr/bin/env bun\nconsole.log('0.0.0');\n");
      chmodSync(join(globalBin, "docks-kit"), 0o755);
      writeFileSync(
        downloadedInstaller,
        `#!/bin/bash
mkdir -p '${bunDir}'
cat > '${bun}' <<'BUN'
#!/bin/bash
case "\${1:-}" in
  add) exit 0 ;;
  pm) printf '%s\\n' '${globalBin}' ;;
  --version) printf '%s\\n' '${VERIFIED_BUN}' ;;
  *) exec '${BUN_RUNTIME}' "$@" ;;
esac
BUN
chmod +x '${bun}'
echo 'non-fatal installer warning' >&2
exit 1
`,
      );
      writeFileSync(
        join(fakeBin, "curl"),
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
      chmodSync(join(fakeBin, "curl"), 0o755);
      const installer = join(root, "install.sh");
      writeFileSync(installer, readFileSync(join(REPO_DIR, "install.sh")));

      const result = spawnSync("/bin/bash", [installer], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: root,
          PATH: fakeBin,
          BUN_INSTALL: join(root, ".bun"),
        },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("non-fatal installer warning");
      expect(result.stderr).toContain("docks-kit installed");
    });

    it("detects and refuses a shadowing docks-kit earlier on PATH", () => {
      const { shadowPath, result } = installerFixture({ shadowKit: true });

      expect(result.status).toBe(1);
      expect(stripVTControlCharacters(result.stderr)).toContain(
        `The docks-kit command on PATH runs '${shadowPath}'`,
      );
      expect(result.stderr).not.toContain("docks-kit ready");
    });

    it("prints captured bootstrap stderr when curl fails", () => {
      const root = mkdtempSync(join(tmpdir(), "docks-install-bootstrap-fail-"));
      roots.push(root);
      const fakeBin = join(root, "test-bin");
      mkdirSync(fakeBin, { recursive: true });
      for (const command of ["bash", "mktemp", "rm", "uname"]) {
        symlinkSync(systemCommand(command), join(fakeBin, command));
      }
      const curl = join(fakeBin, "curl");
      writeFileSync(curl, "#!/bin/bash\necho 'curl: (6) could not resolve host' >&2\nexit 6\n");
      chmodSync(curl, 0o755);
      const installer = join(root, "install.sh");
      writeFileSync(installer, readFileSync(join(REPO_DIR, "install.sh")));

      const result = spawnSync("/bin/bash", [installer], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: root,
          PATH: fakeBin,
          BUN_INSTALL: join(root, ".bun"),
        },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("curl: (6) could not resolve host");
      expect(stripVTControlCharacters(result.stderr)).toContain("Bun install failed");
    });

    it("normalizes a relative BUN_INSTALL to an absolute path and exports it to bun", () => {
      const root = mkdtempSync(join(tmpdir(), "docks-install-rel-bun-"));
      roots.push(root);
      const relBunRoot = join(root, "rel-bun");
      const relBunDir = join(relBunRoot, "bin");
      const globalBin = join(root, "global-bin");
      const probePathLog = join(root, "probe-path.log");
      const bunInstallLog = join(root, "bun-install.log");
      mkdirSync(relBunDir, { recursive: true });
      mkdirSync(globalBin, { recursive: true });

      const bun = join(relBunDir, "bun");
      writeFileSync(
        bun,
        `#!/bin/bash
if [[ -n "\${BUN_INSTALL:-}" && "$BUN_INSTALL" != /* ]]; then
  printf 'error: BUN_INSTALL is not an absolute path: %s\\n' "$BUN_INSTALL" >&2
  exit 1
fi
if [[ -n "\${BUN_INSTALL:-}" ]]; then
  printf '%s\\n' "$BUN_INSTALL" >> '${bunInstallLog}'
fi
case "\${1:-}" in
  add) exit 0 ;;
  pm) printf '%s\\n' '${globalBin}' ;;
  --version) printf '%s\\n' '${BUN_FLOOR}' ;;
  *) exit 2 ;;
esac
`,
      );
      chmodSync(bun, 0o755);

      const cli = join(globalBin, "docks-kit");
      writeFileSync(cli, `#!/bin/bash\nprintf '%s\\n' "$PATH" > '${probePathLog}'\n`);
      chmodSync(cli, 0o755);

      const installer = join(root, "install.sh");
      writeFileSync(installer, readFileSync(join(REPO_DIR, "install.sh")));

      const result = spawnSync("/bin/bash", [installer], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: root,
          PATH: "/usr/bin:/bin",
          BUN_INSTALL: "rel-bun",
          CDPATH: ".",
        },
      });

      expect(result.status, result.stderr).toBe(0);
      const recordedInstalls = readFileSync(bunInstallLog, "utf8").trim().split("\n");
      expect(recordedInstalls.length).toBeGreaterThan(0);
      for (const recorded of recordedInstalls) {
        expect(isAbsolute(recorded)).toBe(true);
        expect(recorded).toBe(relBunRoot);
      }
      const bunLink = join(root, ".local", "bin", "bun");
      const linkTarget = readlinkSync(bunLink);
      expect(isAbsolute(linkTarget)).toBe(true);
      expect(linkTarget).toBe(bun);
      const probePathHead = readFileSync(probePathLog, "utf8").trim().split(delimiter)[0];
      expect(probePathHead).toBe(relBunDir);
      const linkedRun = spawnSync(bunLink, ["--version"], { cwd: tmpdir(), encoding: "utf8" });
      expect(linkedRun.status, linkedRun.stderr).toBe(0);
      expect(linkedRun.stdout.trim()).toBe(BUN_FLOOR);
    });

    it("resolves a relative PATH bun entry to a clean single-line absolute symlink when CDPATH is set", () => {
      const root = mkdtempSync(join(tmpdir(), "docks-install-rel-path-bun-"));
      roots.push(root);
      const relBunDir = join(root, "rel-path-bun", "bin");
      const globalBin = join(root, "global-bin");
      const probePathLog = join(root, "probe-path.log");
      mkdirSync(relBunDir, { recursive: true });
      mkdirSync(globalBin, { recursive: true });

      const bun = join(relBunDir, "bun");
      writeFileSync(
        bun,
        `#!/bin/bash
case "\${1:-}" in
  add) exit 0 ;;
  pm) printf '%s\\n' '${globalBin}' ;;
  --version) printf '%s\\n' '${BUN_FLOOR}' ;;
  *) exit 2 ;;
esac
`,
      );
      chmodSync(bun, 0o755);

      const cli = join(globalBin, "docks-kit");
      writeFileSync(cli, `#!/bin/bash\nprintf '%s\\n' "$PATH" > '${probePathLog}'\n`);
      chmodSync(cli, 0o755);

      const installer = join(root, "install.sh");
      writeFileSync(installer, readFileSync(join(REPO_DIR, "install.sh")));

      const result = spawnSync("/bin/bash", [installer], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: root,
          PATH: "rel-path-bun/bin:/usr/bin:/bin",
          BUN_INSTALL: join(root, ".bun"),
          CDPATH: ".",
        },
      });

      expect(result.status, result.stderr).toBe(0);
      const bunLink = join(root, ".local", "bin", "bun");
      const linkTarget = readlinkSync(bunLink);
      expect(linkTarget).not.toContain("\n");
      expect(isAbsolute(linkTarget)).toBe(true);
      expect(linkTarget).toBe(bun);
      const probePathHead = readFileSync(probePathLog, "utf8").trim().split(delimiter)[0];
      expect(probePathHead).toBe(relBunDir);
      const linkedRun = spawnSync(bunLink, ["--version"], { cwd: tmpdir(), encoding: "utf8" });
      expect(linkedRun.status, linkedRun.stderr).toBe(0);
      expect(linkedRun.stdout.trim()).toBe(BUN_FLOOR);
    });
  });

  describe.skipIf(skipWindowsInstaller)(powershellExecutionSuiteLabel, () => {
    it("rejects Windows-ARM64 before it downloads Bun or runs bun add", () => {
      if (pwshExecutable === null)
        throw new Error("install.ps1 requires a resolvable pwsh interpreter");
      const root = mkdtempSync(join(tmpdir(), "docks-install-windows-"));
      roots.push(root);
      const fakeBin = join(root, "test-bin");
      const bunLog = join(root, "bun-argv.log");
      mkdirSync(fakeBin, { recursive: true });
      // This stub shadows a real Bun on PATH, so a missing host check records
      // the `bun add` call here instead of installing the published package.
      writeFileSync(join(fakeBin, "bun.cmd"), `@echo off\r\necho %*>>"${bunLog}"\r\nexit /b 0\r\n`);
      const installer = join(root, "install.ps1");
      copyFileSync(join(REPO_DIR, "install.ps1"), installer);

      // Assign the two architecture variables inside the session, as the
      // PowerShell launcher suite does, so the case under test owns them.
      const command = [
        "$env:PROCESSOR_ARCHITECTURE='ARM64'",
        "$env:PROCESSOR_ARCHITEW6432=''",
        `& ${powershellLiteral(installer)}`,
        "exit $LASTEXITCODE",
      ].join("; ");
      const result = spawnSync(
        pwshExecutable,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
        {
          encoding: "utf8",
          env: childEnv({
            HOME: root,
            USERPROFILE: root,
            BUN_INSTALL: join(root, ".bun"),
            PATH: [fakeBin, process.env.PATH ?? ""].join(delimiter),
          }),
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`[err] unsupported host Windows-ARM64; ${MATRIX_SENTENCE}`);
      expect(result.stderr).not.toContain("Bun not found");
      expect(result.stderr).not.toContain("Installing docks-kit via bun");
      expect(existsSync(bunLog), "bun ran").toBe(false);
    });

    it("installs the package past a stale Bun cache on a supported x64 host", () => {
      if (pwshExecutable === null)
        throw new Error("install.ps1 requires a resolvable pwsh interpreter");
      const root = mkdtempSync(join(tmpdir(), "docks-install-windows-"));
      roots.push(root);
      const fakeBin = join(root, "test-bin");
      const globalBin = join(root, "global-bin");
      const bunLog = join(root, "bun-argv.log");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(globalBin, { recursive: true });
      writeFileSync(
        join(fakeBin, "bun.cmd"),
        `@echo off\r\necho %*>>"${bunLog}"\r\nif "%~1"=="pm" echo ${globalBin}\r\nexit /b 0\r\n`,
      );
      writeFileSync(
        join(globalBin, "docks-kit.cmd"),
        `@echo off\r\nif "%~1"=="--version" exit /b 0\r\nexit /b 1\r\n`,
      );
      const installer = join(root, "install.ps1");
      copyFileSync(join(REPO_DIR, "install.ps1"), installer);

      const command = [
        "$env:PROCESSOR_ARCHITECTURE='AMD64'",
        "$env:PROCESSOR_ARCHITEW6432=''",
        `& ${powershellLiteral(installer)}`,
        "exit $LASTEXITCODE",
      ].join("; ");
      const result = spawnSync(
        pwshExecutable,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
        {
          encoding: "utf8",
          env: childEnv({
            HOME: root,
            USERPROFILE: root,
            BUN_INSTALL: join(root, ".bun"),
            // The global bin comes before any docks-kit of the host, so the
            // shadow check resolves the fixture command.
            PATH: [fakeBin, globalBin, process.env.PATH ?? ""].join(delimiter),
          }),
        },
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(`docks-kit installed in '${globalBin}'`);
      expect(readFileSync(bunLog, "utf8")).toContain("add -g --no-cache docks-kit@latest");
    });

    it("prints captured bootstrap output and removes temp files when powershell installer fails", () => {
      if (pwshExecutable === null)
        throw new Error("install.ps1 requires a resolvable pwsh interpreter");
      const root = mkdtempSync(join(tmpdir(), "docks-install-windows-bootstrap-"));
      roots.push(root);
      const emptyBin = join(root, "test-bin");
      const tempDir = join(root, "tmp");
      mkdirSync(emptyBin);
      mkdirSync(tempDir);

      const command = [
        `$env:PATH=${powershellLiteral(emptyBin)}`,
        "$env:PROCESSOR_ARCHITECTURE='AMD64'",
        "$env:PROCESSOR_ARCHITEW6432=''",
        "function Invoke-WebRequest([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing) { Set-Content -LiteralPath $OutFile -Value '' }",
        "function powershell.exe { Write-Error 'installer stderr detail'; Write-Output 'installer stdout detail' }",
        `& ${powershellLiteral(join(REPO_DIR, "install.ps1"))}`,
        "exit $LASTEXITCODE",
      ].join("\n");
      const result = spawnSync(
        pwshExecutable,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
        {
          cwd: root,
          encoding: "utf8",
          env: childEnv({
            HOME: root,
            USERPROFILE: root,
            BUN_INSTALL: join(root, ".bun"),
            TEMP: tempDir,
            TMP: tempDir,
            TMPDIR: tempDir,
          }),
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("installer stderr detail");
      expect(result.stderr).toContain("installer stdout detail");
      expect(result.stderr).toContain("[err] Bun install failed. Install manually: https://bun.sh");
      expect(readdirSync(tempDir).filter((name) => name.startsWith("bun-install-"))).toEqual([]);
    });

    it("tolerates bun add stderr, skips stale-shim removal when USERPROFILE is blank, and scopes Bun onto PATH during the probe", () => {
      if (pwshExecutable === null)
        throw new Error("install.ps1 requires a resolvable pwsh interpreter");
      const root = mkdtempSync(join(tmpdir(), "docks-install-windows-probe-"));
      roots.push(root);
      const earlierBin = join(root, "earlier-bin");
      const fakeBin = join(root, "test-bin");
      const globalBin = join(root, "global-bin");
      const probePathFile = join(root, "probe-path.txt");
      const beforePathFile = join(root, "before-path.txt");
      const afterPathFile = join(root, "after-path.txt");
      mkdirSync(earlierBin, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(globalBin, { recursive: true });
      writeFileSync(
        join(fakeBin, "bun.cmd"),
        [
          "@echo off",
          'if "%~1"=="--version" goto ver',
          'if "%~1"=="add" goto add',
          'if "%~1"=="pm" goto pm',
          "exit /b 2",
          ":ver",
          `echo ${BUN_FLOOR}`,
          "exit /b 0",
          ":add",
          "echo bun add warning 1>&2",
          "exit /b 0",
          ":pm",
          `echo ${globalBin}`,
          "exit /b 0",
          "",
        ].join("\r\n"),
      );
      writeFileSync(
        join(globalBin, "docks-kit.cmd"),
        [
          "@echo off",
          `set PATH>"${probePathFile}"`,
          'if "%~1"=="--version" exit /b 0',
          "exit /b 1",
          "",
        ].join("\r\n"),
      );
      const installer = join(root, "install.ps1");
      copyFileSync(join(REPO_DIR, "install.ps1"), installer);
      const initialPath = [earlierBin, fakeBin, globalBin, process.env.PATH ?? ""].join(delimiter);

      const command = [
        "$env:PROCESSOR_ARCHITECTURE='AMD64'",
        "$env:PROCESSOR_ARCHITEW6432=''",
        "$env:USERPROFILE=''",
        "$beforePath = $env:PATH",
        `& ${powershellLiteral(installer)}`,
        "$installExit = $LASTEXITCODE",
        `[IO.File]::WriteAllText(${powershellLiteral(beforePathFile)}, $beforePath)`,
        `[IO.File]::WriteAllText(${powershellLiteral(afterPathFile)}, $env:PATH)`,
        "exit $installExit",
      ].join("; ");
      const result = spawnSync(
        pwshExecutable,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
        {
          encoding: "utf8",
          env: childEnv({
            HOME: root,
            USERPROFILE: "",
            BUN_INSTALL: join(root, ".bun"),
            PATH: initialPath,
          }),
        },
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(`docks-kit installed in '${globalBin}'`);
      const probePathLine = readFileSync(probePathFile, "utf8")
        .split(/\r?\n/)
        .find((line) => /^PATH=/i.test(line));
      const probeEntries = (probePathLine ?? "").slice(5).split(";");
      expect(probeEntries[0]).toBe(fakeBin);
      expect(readFileSync(afterPathFile, "utf8")).toBe(readFileSync(beforePathFile, "utf8"));
    });

    it("prints captured probe output and restores PATH when docks-kit --version fails", () => {
      if (pwshExecutable === null)
        throw new Error("install.ps1 requires a resolvable pwsh interpreter");
      const root = mkdtempSync(join(tmpdir(), "docks-install-windows-probe-fail-"));
      roots.push(root);
      const earlierBin = join(root, "earlier-bin");
      const fakeBin = join(root, "test-bin");
      const globalBin = join(root, "global-bin");
      const beforePathFile = join(root, "before-path.txt");
      const afterPathFile = join(root, "after-path.txt");
      mkdirSync(earlierBin, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(globalBin, { recursive: true });
      writeFileSync(
        join(fakeBin, "bun.cmd"),
        [
          "@echo off",
          'if "%~1"=="--version" goto ver',
          'if "%~1"=="add" goto add',
          'if "%~1"=="pm" goto pm',
          "exit /b 2",
          ":ver",
          `echo ${BUN_FLOOR}`,
          "exit /b 0",
          ":add",
          "exit /b 0",
          ":pm",
          `echo ${globalBin}`,
          "exit /b 0",
          "",
        ].join("\r\n"),
      );
      writeFileSync(
        join(globalBin, "docks-kit.cmd"),
        ["@echo off", "1>&2 echo.", "echo probe failure detail 1>&2", "exit /b 9", ""].join("\r\n"),
      );
      const installer = join(root, "install.ps1");
      copyFileSync(join(REPO_DIR, "install.ps1"), installer);
      const initialPath = [earlierBin, fakeBin, globalBin, process.env.PATH ?? ""].join(delimiter);

      const command = [
        "$env:PROCESSOR_ARCHITECTURE='AMD64'",
        "$env:PROCESSOR_ARCHITEW6432=''",
        "$beforePath = $env:PATH",
        `& ${powershellLiteral(installer)}`,
        "$installExit = $LASTEXITCODE",
        `[IO.File]::WriteAllText(${powershellLiteral(beforePathFile)}, $beforePath)`,
        `[IO.File]::WriteAllText(${powershellLiteral(afterPathFile)}, $env:PATH)`,
        "exit $installExit",
      ].join("; ");
      const result = spawnSync(
        pwshExecutable,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
        {
          encoding: "utf8",
          env: childEnv({
            HOME: root,
            USERPROFILE: root,
            BUN_INSTALL: join(root, ".bun"),
            PATH: initialPath,
          }),
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("probe failure detail");
      expect(result.stderr).not.toContain("RemoteException");
      expect(result.stderr).toContain("did not run.");
      expect(result.stderr).not.toContain("docks-kit ready");
      expect(readFileSync(afterPathFile, "utf8")).toBe(readFileSync(beforePathFile, "utf8"));
    });
  });
});
