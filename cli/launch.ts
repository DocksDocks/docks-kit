#!/usr/bin/env bun
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const COMPILE_TIMEOUT_MS = 8_000;
const PROGRAM_FILE = /^[a-f0-9]{64}\.aot$/;
const BUNDLE_NAME = "docks-kit.js";
const COMPILE_CONFIG = "tsconfig.json";
const COMPILE_OUTPUT = "program.aot";
const cli = import.meta.dir;
const bundle = join(cli, "dist", BUNDLE_NAME);
const windows = process.platform === "win32";
const mode = process.env.DOCKS_KIT_NATIVE;
const args = process.argv.slice(2);
const HASH_CHUNK = Buffer.allocUnsafe(256 * 1024);

function canCompile(): boolean {
  if (mode === "0" || args.includes("update") || args.includes("--wizard")) return false;
  if (process.env.BUN_OPTIONS || process.env.NODE_OPTIONS || process.env.BUN_INSPECT) return false;
  if (process.execArgv.some((arg) => arg !== "--no-install" && arg !== "--no-env-file"))
    return false;
  for (const path in require.cache) {
    if (path !== import.meta.path) return false;
  }
  return Bun.semver.satisfies(Bun.version, ">=1.5.0") && (windows || process.execve !== undefined);
}

function runtimePrefix(): string {
  const bun = statSync(process.execPath, { bigint: true });
  return `${[
    process.platform,
    process.arch,
    Bun.version,
    Bun.revision,
    bun.dev,
    bun.ino,
    bun.size,
    bun.mtimeNs,
    bun.ctimeNs,
  ].join(":")}:`;
}

function updateHashFromFile(hash: Bun.CryptoHasher, path: string): void {
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const size = readSync(fd, HASH_CHUNK, 0, HASH_CHUNK.length, null);
      if (size === 0) break;
      hash.update(size === HASH_CHUNK.length ? HASH_CHUNK : HASH_CHUNK.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
}

function cacheKeyFromFile(prefix: string, path: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(prefix);
  updateHashFromFile(hash, path);
  return hash.digest("hex");
}

function cacheKeyFromBytes(prefix: string, source: Buffer): string {
  return new Bun.CryptoHasher("sha256").update(prefix).update(source).digest("hex");
}

function programName(path: string, key: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(key);
  updateHashFromFile(hash, path);
  return `${hash.digest("hex")}.aot`;
}

function privateEntry(entry: Stats): boolean {
  return (
    !entry.isSymbolicLink() &&
    (windows || (entry.uid === process.geteuid?.() && (entry.mode & 0o077) === 0))
  );
}

function checkedProgram(dir: string, folder: Stats, key: string): string | undefined {
  if (!folder.isDirectory() || !privateEntry(folder)) return undefined;
  const [name, extra] = readdirSync(dir);
  if (extra !== undefined || !name || !PROGRAM_FILE.test(name)) return undefined;
  const path = join(dir, name);
  const file = lstatSync(path);
  if (!file.isFile() || !privateEntry(file) || file.nlink !== 1 || file.size === 0)
    return undefined;
  return programName(path, key) === name ? path : undefined;
}

function buildOwnerExited(name: string): boolean {
  const owner = /^\.compile-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(name);
  if (!owner) return false;
  const pid = Number(owner[1]);
  if (!Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

function isBuildFile(file: string): boolean {
  return (
    file === BUNDLE_NAME ||
    file === COMPILE_CONFIG ||
    file === COMPILE_OUTPUT ||
    PROGRAM_FILE.test(file)
  );
}

function reclaimInterruptedBuilds(): void {
  for (const name of readdirSync(cli)) {
    if (!buildOwnerExited(name)) continue;

    const stage = join(cli, name);
    try {
      const entry = lstatSync(stage);
      if (!entry.isDirectory() || !privateEntry(entry)) continue;
      const files = readdirSync(stage);
      if (!files.every(isBuildFile)) continue;
      for (const file of files) unlinkSync(join(stage, file));
      rmdirSync(stage);
    } catch {
      continue;
    }
  }
}

function compile(prefix: string, dir: string, key: string): string | undefined {
  const source = readFileSync(bundle);
  if (cacheKeyFromBytes(prefix, source) !== key) return undefined;
  const stage = mkdtempSync(join(cli, `.compile-${process.pid}-`));
  try {
    const input = join(stage, BUNDLE_NAME);
    const config = join(stage, COMPILE_CONFIG);
    const output = join(stage, COMPILE_OUTPUT);
    writeFileSync(input, source);
    writeFileSync(config, '{"compilerOptions":{"types":[],"allowJs":true}}');
    const build = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--no-install",
        "--no-env-file",
        "compile",
        "--no-script",
        "--no-macros",
        "--no-compile-runtime",
        `./${BUNDLE_NAME}`,
        "--outfile",
        output,
      ],
      cwd: stage,
      env: windows ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ["ignore", "ignore", "ignore"],
      timeout: COMPILE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (!build.success) return undefined;
    unlinkSync(input);
    unlinkSync(config);
    if (!windows) chmodSync(output, 0o600);
    const name = programName(output, key);
    renameSync(output, join(stage, name));
    try {
      renameSync(stage, dir);
    } catch (error) {
      const existing = lstatSync(dir, { throwIfNoEntry: false });
      if (!existing) throw error;
      return checkedProgram(dir, existing, key);
    }
    return join(dir, name);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function nativeProgram(): string | undefined {
  const install = lstatSync(cli);
  if (
    !install.isDirectory() ||
    (!windows && (install.uid !== process.geteuid?.() || (install.mode & 0o022) !== 0))
  )
    return undefined;
  const prefix = runtimePrefix();
  const key = cacheKeyFromFile(prefix, bundle);
  const dir = join(cli, `.native-${key}`);
  reclaimInterruptedBuilds();
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  return folder ? checkedProgram(dir, folder, key) : compile(prefix, dir, key);
}

const leaveConsoleInterruptToChild = (): void => undefined;

function launch(): Bun.Subprocess | undefined {
  if (!canCompile()) return undefined;
  try {
    const program = nativeProgram();
    if (!program) return undefined;
    const cmd = [process.execPath, "--aot-program-file", program, "--", ...args];
    const env = { ...process.env, DOCKS_KIT_HOME: process.env.DOCKS_KIT_HOME || dirname(cli) };
    if (!windows) return process.execve?.(process.execPath, cmd, env);
    process.on("SIGINT", leaveConsoleInterruptToChild);
    return Bun.spawn({ cmd, env, stdio: ["inherit", "inherit", "inherit"] });
  } catch (error) {
    if (mode === "trace") console.error("docks-kit: native launch unavailable:", error);
    return undefined;
  }
}

const child = launch();
if (child) process.exitCode = await child.exited;
if (windows) process.off("SIGINT", leaveConsoleInterruptToChild);
if (!child) await import(pathToFileURL(bundle).href);
