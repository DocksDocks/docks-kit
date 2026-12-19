import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../../../../package.json" with { type: "json" };

const REPO = realpathSync(join(import.meta.dirname, "../../../.."));
const BUNDLE = join(REPO, "cli/dist/docks-kit.js");
const SOURCE = join(REPO, "cli/src/main.ts");
const RUN_FLAGS = ["--no-env-file", "--no-install"];
const CASES = [
  [["--version"], 0, version],
  [["--help"], 0, "docks-kit <subcommand> [flags]"],
  [["docs", "install"], 0, "# Installing docks-kit"],
  [["sync", "--dry-run"], 0, "--- Sync complete ---"],
  [["toolchain", "ensure", "bun", "--dry-run"], 0, `[dry-run] bun present (${Bun.version})`],
  [["sync", "omp", "--dry-run"], 1, 'Unexpected positional argument: "omp"'],
  [["sync", "--dry-run", "--prune"], 2, "unknown flag --prune for 'sync'"],
] as const;

function compare(root: string): void {
  const cwd = join(root, "unrelated");
  const home = join(root, "home");
  const kit = join(root, "kit");
  const native = join(root, "docks-kit");
  const bun = process.execPath;
  for (const dir of [cwd, home, kit]) mkdirSync(dir);
  copyFileSync(join(REPO, "package.json"), join(kit, "package.json"));
  symlinkSync(bun, join(root, "bun"));
  const env = { HOME: home, DOCKS_KIT_HOME: kit, PATH: `${root}:/usr/bin:/bin`, TMPDIR: root };

  function run(command: string, args: readonly string[], expected: number, timeout = 15_000) {
    const result = spawnSync(command, args, {
      cwd,
      env,
      timeout,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!result.error && !result.signal && result.status === expected) return result;
    const call = `${command} ${args.join(" ")}`;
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

  for (const args of [
    [...RUN_FLAGS, join(REPO, "cli/scripts/build-bundle.ts")],
    ["compile", "--no-script", BUNDLE, "--outfile", native],
  ]) {
    const { stderr } = run(bun, args, 0, 180_000);
    if (stderr.length > 0) process.stderr.write(stderr);
  }

  const candidates = [
    ["bundle", bun, [...RUN_FLAGS, BUNDLE]],
    ["native", native, []],
  ] as const;
  for (const [args, status, marker] of CASES) {
    const source = run(bun, [...RUN_FLAGS, SOURCE, ...args], status);
    const output = status === 0 ? "stdout" : "stderr";
    if (!source[output].includes(marker)) {
      throw new Error(`source ${args.join(" ")}: missing ${JSON.stringify(marker)} on ${output}`);
    }
    for (const [name, command, prefix] of candidates) {
      const result = run(command, [...prefix, ...args], status);
      for (const stream of ["stdout", "stderr"] as const) {
        if (!source[stream].equals(result[stream])) {
          throw new Error(`${name} ${args.join(" ")}: ${stream} differs from source`);
        }
      }
    }
  }
}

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
if (tmp === REPO || tmp.startsWith(`${REPO}/`)) {
  throw new Error("Set TMPDIR to a folder outside the checkout");
}
const root = mkdtempSync(join(tmp, "docks-kit-bun-parity-"));
try {
  compare(root);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`bun-parity: source, bundle and native match (${CASES.length} cases)`);
