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
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const COMPILE_TIMEOUT_MS = 8_000;
const cli = import.meta.dir;
const bundle = join(cli, "dist", "docks-kit.js");
const windows = process.platform === "win32";
const mode = process.env.DOCKS_KIT_NATIVE;
const args = process.argv.slice(2);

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

function cacheKey(source: Buffer): string {
  const bun = statSync(process.execPath, { bigint: true });
  const runtime = [
    process.platform,
    process.arch,
    Bun.version,
    Bun.revision,
    bun.dev,
    bun.ino,
    bun.size,
    bun.mtimeNs,
    bun.ctimeNs,
  ];
  return new Bun.CryptoHasher("sha256")
    .update(runtime.join(":") + ":")
    .update(source)
    .digest("hex");
}

function programName(path: string, key: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(key);
  const block = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const size = readSync(fd, block, 0, block.length, null);
      if (size === 0) break;
      hash.update(size === block.length ? block : block.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
  return `${hash.digest("hex")}.aot`;
}

function privateEntry(entry: Stats): boolean {
  return (
    !entry.isSymbolicLink() &&
    (windows || (entry.uid === process.geteuid?.() && (entry.mode & 0o077) === 0))
  );
}

function checkedProgram(dir: string, key: string): string | undefined {
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || !privateEntry(folder)) return undefined;
  const [name, extra] = readdirSync(dir);
  if (extra !== undefined || !name || !/^[a-f0-9]{64}\.aot$/.test(name)) return undefined;
  const path = join(dir, name);
  const file = lstatSync(path);
  if (!file.isFile() || !privateEntry(file) || file.nlink !== 1 || file.size === 0)
    return undefined;
  return programName(path, key) === name ? path : undefined;
}

function compile(source: Buffer, dir: string, key: string): string | undefined {
  const stage = mkdtempSync(join(cli, ".compile-"));
  try {
    const input = join(stage, "docks-kit.js");
    const config = join(stage, "tsconfig.json");
    const output = join(stage, "program.aot");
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
        "./docks-kit.js",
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
      if (!lstatSync(dir, { throwIfNoEntry: false })) throw error;
      return checkedProgram(dir, key);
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
  const source = readFileSync(bundle);
  const key = cacheKey(source);
  const dir = join(cli, `.native-${key}`);
  return lstatSync(dir, { throwIfNoEntry: false })
    ? checkedProgram(dir, key)
    : compile(source, dir, key);
}

function launch(): Bun.Subprocess | undefined {
  if (!canCompile()) return undefined;
  try {
    const program = nativeProgram();
    if (!program) return undefined;
    const cmd = [process.execPath, "--aot-program-file", program, "--", ...args];
    const env = { ...process.env, DOCKS_KIT_HOME: process.env.DOCKS_KIT_HOME || dirname(cli) };
    if (!windows) return process.execve?.(process.execPath, cmd, env);
    return Bun.spawn({ cmd, env, stdio: ["inherit", "inherit", "inherit"] });
  } catch (error) {
    if (mode === "trace") console.error("docks-kit: native launch unavailable:", error);
    return undefined;
  }
}

const child = launch();
if (child) process.exitCode = await child.exited;
else await import(pathToFileURL(bundle).href);
