import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "vitest";
import manifest from "../../../package.json" with { type: "json" };
import { BUNDLE_PATH } from "../../scripts/build-bundle";
import { nativeTestEnv } from "../../scripts/native-smoke";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { removeFolder } from "../lib/extensions/harness";
import { SPAWN_TIMEOUT_MS, TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

function command(revision: string): string {
  return `import { appendFileSync } from "node:fs";
const native = Bun.isStandaloneExecutable;
const args = process.argv.slice(native ? 3 : 2);
if (args[0] === "home") args.push(process.env.DOCKS_KIT_HOME);
console.log(JSON.stringify(["${revision}", native, ...args]));
if (args[0] === "mutate") {
  appendFileSync("events", "write\\n");
  console.error("failed after write");
  process.exitCode = 37;
}`;
}

interface LaunchResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const output = (revision: string, native: boolean, ...args: string[]): string =>
  `${JSON.stringify([revision, native, ...args])}\n`;

function fixtureDir(context: TestContext, prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  context.onTestFinished(() => removeFolder(dir));
  return dir;
}

function runBunAsync(
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeout: number },
): Promise<LaunchResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      BUN_RUNTIME,
      [...args],
      { cwd: options.cwd, env: options.env, timeout: options.timeout, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== "number") {
          rejectPromise(error);
          return;
        }
        resolvePromise({
          status: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          stdout,
          stderr,
        });
      },
    );
  });
}

function createLaunchFixture(context: TestContext) {
  const root = fixtureDir(context, "native launch-");
  const kit = join(root, "node_modules", "docks-kit");
  const bundle = join(kit, BUNDLE_PATH);
  const bin = manifest.bin["docks-kit"];
  const entry = join(kit, bin);
  mkdirSync(dirname(bundle), { recursive: true, mode: 0o700 });
  writeFileSync(join(kit, "package.json"), JSON.stringify(manifest));
  if (entry !== bundle) copyFileSync(join(import.meta.dirname, "../../..", bin), entry);
  writeFileSync(bundle, command("one"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { compile: "exit 1" } }));
  const env = { ...nativeTestEnv(), HOME: root, USERPROFILE: root };
  const options = { cwd: root, env, timeout: SPAWN_TIMEOUT_MS };
  const programs = () =>
    readdirSync(kit, { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".aot"));
  const launch = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    runBunAsync([entry, ...args], { ...options, env: { ...env, ...extra } });
  return { root, kit, bundle, entry, env, options, programs, launch };
}

describe("native launch", () => {
  it.concurrent(
    "publishes one artifact under concurrent launch, honors DOCKS_KIT_HOME, and never replays a failing mutation",
    async (context) => {
      const { root, kit, entry, options, programs, launch } = createLaunchFixture(context);
      const starts = await Promise.all(
        ["left", "right"].map(async (word) => {
          const run = await promisify(execFile)(BUN_RUNTIME, [entry, word], options);
          return [run.stdout, run.stderr];
        }),
      );
      context.expect(starts).toEqual([
        [output("one", true, "left"), ""],
        [output("one", true, "right"), ""],
      ]);
      context.expect((await launch(["home"])).stdout).toBe(output("one", true, "home", kit));
      context
        .expect((await launch(["home"], { DOCKS_KIT_HOME: root })).stdout)
        .toBe(output("one", true, "home", root));
      const first = programs();
      context.expect(first).toHaveLength(1);
      const path = join(kit, first[0]);
      const installed = statSync(path, { bigint: true });
      context.expect(await launch(["mutate"])).toEqual({
        status: 37,
        stdout: output("one", true, "mutate"),
        stderr: "failed after write\n",
      });
      context.expect(readFileSync(join(root, "events"), "utf8")).toBe("write\n");
      context.expect(statSync(path, { bigint: true }).mtimeNs).toBe(installed.mtimeNs);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.concurrent(
    "falls back to JavaScript from a warm cache for update, opt-out, runtime options, wizard, and preload",
    async (context) => {
      const { root, kit, programs, launch } = createLaunchFixture(context);
      context.expect((await launch(["warm"])).stdout).toBe(output("one", true, "warm"));
      const first = programs();
      context.expect(first).toHaveLength(1);
      context
        .expect((await launch(["update", "--no-sync"])).stdout)
        .toBe(output("one", false, "update", "--no-sync"));
      context
        .expect((await launch(["opt-out"], { DOCKS_KIT_NATIVE: "0" })).stdout)
        .toBe(output("one", false, "opt-out"));

      for (const [option, value] of [
        ["BUN_INSPECT", "127.0.0.1:0"],
        ["BUN_OPTIONS", "--no-install"],
        ["NODE_OPTIONS", "--no-warnings"],
      ]) {
        context.expect
          .soft(await launch([option, "two words"], { [option]: value }), option)
          .toEqual({
            status: 0,
            stdout: output("one", false, option, "two words"),
            stderr: "",
          });
      }

      const wizard = await launch(["--wizard"]);
      writeFileSync(
        join(root, "preload.ts"),
        'process.on("exit", () => console.log("preload exit"));',
      );
      writeFileSync(join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      const preloaded = await launch(["with-preload"]);
      writeFileSync(join(root, "bunfig.toml"), "");
      context.expect([wizard, preloaded]).toEqual([
        { status: 0, stdout: output("one", false, "--wizard"), stderr: "" },
        {
          status: 0,
          stdout: output("one", false, "with-preload") + "preload exit\n",
          stderr: "",
        },
      ]);
      context.expect(programs()).toEqual(first);
      context.expect(existsSync(join(kit, first[0]))).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32").concurrent(
    "falls back to JavaScript when the entry folder or compiled binary is group-readable on POSIX",
    async (context) => {
      const { kit, entry, programs, launch } = createLaunchFixture(context);
      context.expect((await launch(["warm"])).stdout).toBe(output("one", true, "warm"));
      const first = programs();
      context.expect(first).toHaveLength(1);
      const path = join(kit, first[0]);
      for (const [target, mode] of [
        [dirname(entry), 0o770],
        [path, 0o640],
      ] as const) {
        const original = statSync(target).mode & 0o777;
        chmodSync(target, mode);
        try {
          context.expect.soft(await launch(["shared"]), target).toEqual({
            status: 0,
            stdout: output("one", false, "shared"),
            stderr: "",
          });
        } finally {
          chmodSync(target, original);
        }
        context.expect((await launch(["restored"])).stdout).toBe(output("one", true, "restored"));
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.concurrent(
    "falls back without replaying a mutation when compilation fails and cleans staging folders",
    async (context) => {
      const { root, bundle, entry, programs, launch } = createLaunchFixture(context);
      context.expect((await launch(["warm"])).stdout).toBe(output("one", true, "warm"));
      const first = programs();
      context.expect(first).toHaveLength(1);

      writeFileSync(join(dirname(bundle), "runtime-only.js"), "export {};");
      writeFileSync(bundle, `import "./runtime-only.js";\n${command("fallback")}`);
      context.expect(await launch(["mutate"])).toEqual({
        status: 37,
        stdout: output("fallback", false, "mutate"),
        stderr: "failed after write\n",
      });
      context.expect(readFileSync(join(root, "events"), "utf8")).toBe("write\n");
      context.expect(programs()).toEqual(first);
      context
        .expect(readdirSync(dirname(entry)).filter((name) => name.startsWith(".compile-")))
        .toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.concurrent(
    "sweeps abandoned staging folders, recompiles on bundle update, and refuses a symlinked binary parent",
    async (context) => {
      const { root, kit, bundle, entry, options, programs, launch } = createLaunchFixture(context);
      context.expect((await launch(["warm-one"])).stdout).toBe(output("one", true, "warm-one"));
      const first = programs();
      context.expect(first).toHaveLength(1);

      const finished = spawnSync(BUN_RUNTIME, ["-e", "0"], options);
      context.expect(finished.status).toBe(0);
      const stage = (pid: number) => {
        const dir = mkdtempSync(join(dirname(entry), `.compile-${pid}-`));
        writeFileSync(join(dir, "docks-kit.js"), "partial");
        return dir;
      };
      const interruptedPeer = stage(finished.pid);
      writeFileSync(join(interruptedPeer, "program.aot"), "partial");
      context.expect((await launch(["cached"])).stdout).toBe(output("one", true, "cached"));
      context.expect(existsSync(interruptedPeer)).toBe(false);

      const abandoned = stage(finished.pid);
      writeFileSync(join(abandoned, "program.aot"), "partial");
      writeFileSync(join(abandoned, "tsconfig.json"), "{}");
      const unpublished = stage(finished.pid);
      writeFileSync(join(unpublished, `${"a".repeat(64)}.aot`), "complete");
      const active = stage(process.pid);
      const unrelated = stage(finished.pid);
      writeFileSync(join(unrelated, "other"), "keep");
      const redirected = mkdtempSync(join(dirname(entry), `.compile-${finished.pid}-`));
      const outside = join(root, "other-build");
      renameSync(redirected, outside);
      writeFileSync(join(outside, "docks-kit.js"), "keep");
      symlinkSync(outside, redirected, "junction");
      const malformed = join(dirname(entry), `.compile-${finished.pid}-not-a-stage`);
      mkdirSync(malformed);
      const shared = stage(finished.pid);
      if (process.platform !== "win32") chmodSync(shared, 0o755);
      writeFileSync(bundle, command("two"));
      context.expect((await launch(["warm"])).stdout).toBe(output("two", true, "warm"));
      context.expect(existsSync(abandoned)).toBe(false);
      context.expect(existsSync(unpublished)).toBe(false);
      context.expect(readFileSync(join(active, "docks-kit.js"), "utf8")).toBe("partial");
      context.expect(readFileSync(join(unrelated, "other"), "utf8")).toBe("keep");
      context.expect(readFileSync(join(unrelated, "docks-kit.js"), "utf8")).toBe("partial");
      context.expect(readFileSync(join(redirected, "docks-kit.js"), "utf8")).toBe("keep");
      context.expect(existsSync(malformed)).toBe(true);
      context.expect(existsSync(shared)).toBe(process.platform !== "win32");
      const allPrograms = programs();
      context.expect(allPrograms).toHaveLength(2);
      context.expect(allPrograms).toContain(first[0]);
      const replacement = allPrograms.filter((p) => p !== first[0]);
      context.expect(replacement).toHaveLength(1);
      const next = join(kit, replacement[0]);
      const moved = join(root, "outside");
      renameSync(dirname(next), moved);
      symlinkSync(moved, dirname(next), "junction");
      context.expect((await launch(["redirect"])).stdout).toBe(output("two", false, "redirect"));
    },
    SPAWN_TIMEOUT_MS,
  );

  it.concurrent(
    "falls back to JavaScript when the compiled binary is damaged",
    async (context) => {
      const { kit, programs, launch } = createLaunchFixture(context);
      context.expect((await launch(["warm"])).stdout).toBe(output("one", true, "warm"));
      const first = programs();
      context.expect(first).toHaveLength(1);
      const path = join(kit, first[0]);
      const bytes = readFileSync(path);
      bytes[bytes.length - 1] ^= 1;
      writeFileSync(path, bytes);
      context.expect(await launch(["damaged"])).toEqual({
        status: 0,
        stdout: output("one", false, "damaged"),
        stderr: "",
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it.concurrent(
    "waits for interrupt cleanup through the installed shim in both modes",
    async (context) => {
      const root = fixtureDir(context, "native interrupt-");
      const pkg = join(root, "pkg");
      const env = {
        ...nativeTestEnv(),
        HOME: root,
        USERPROFILE: root,
        BUN_INSTALL_CACHE_DIR: join(root, "cache"),
      };
      const options = { cwd: root, env, timeout: SPAWN_TIMEOUT_MS } as const;
      const { name, version, bin, type } = manifest;
      mkdirSync(dirname(join(pkg, BUNDLE_PATH)), { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version, bin, type }));
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ dependencies: { [name]: "file:./pkg" } }),
      );
      const launcher = bin["docks-kit"];
      copyFileSync(join(import.meta.dirname, "../../..", launcher), join(pkg, launcher));
      writeFileSync(
        join(pkg, BUNDLE_PATH),
        `import { writeFileSync } from "node:fs";
const mode = Bun.isStandaloneExecutable ? "native" : "javascript";
const deadline = setTimeout(() => process.exit(7), ${TEST_TIMEOUT_MS});
process.once("SIGINT", () => {
  clearTimeout(deadline);
  setTimeout(() => {
    writeFileSync(mode, "complete");
    process.exit(130);
  }, 100);
});
console.log("ready-" + mode);`,
      );
      const install = await runBunAsync(["install", "--ignore-scripts"], options);
      context.expect(install.status, install.stderr).toBe(0);
      if (process.platform !== "win32") chmodSync(join(root, "node_modules", name, "cli"), 0o700);

      const driver = String.raw`
import { existsSync } from "node:fs";
import { resolve } from "node:path";
const windows = process.platform === "win32";
const ctrlC = "\x03";
const bin = resolve("node_modules/.bin/docks-kit" + (windows ? ".exe" : ""));
for (const mode of ["javascript", "native"]) {
  let output = "";
  let sent = false;
  await using terminal = new Bun.Terminal({
    data(term, bytes) {
      output += new TextDecoder().decode(bytes);
      if (sent || !output.includes("ready-" + mode)) return;
      sent = true;
      if (windows) term.write(ctrlC);
      else child.kill("SIGINT");
    },
  });
  const env = mode === "javascript" ? { ...process.env, DOCKS_KIT_NATIVE: "0" } : process.env;
  const child = Bun.spawn([bin, "interrupt"], { env, terminal, timeout: ${TEST_TIMEOUT_MS} });
  const code = await child.exited;
  console.log(mode, code, sent, existsSync(mode));
  if (code !== 130) console.error(output);
}`;
      const result = await runBunAsync(["-e", driver], options);
      context.expect(result.status, result.stderr).toBe(0);
      context
        .expect(result.stdout.trim().split(/\r?\n/), result.stderr)
        .toEqual(["javascript 130 true true", "native 130 true true"]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
