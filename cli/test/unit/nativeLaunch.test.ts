import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import manifest from "../../../package.json" with { type: "json" };
import { BUNDLE_PATH } from "../../scripts/build-bundle";
import { nativeTestEnv } from "../../scripts/native-smoke";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { tempDir } from "../lib/extensions/harness";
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

it(
  "pins compiled execution to the installed bundle and never replays a command",
  async () => {
    const root = tempDir("native launch-");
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
    const launch = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(BUN_RUNTIME, [entry, ...args], {
        ...options,
        env: { ...env, ...extra },
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    const output = (revision: string, native: boolean, ...args: string[]) =>
      `${JSON.stringify([revision, native, ...args])}\n`;

    const starts = await Promise.all(
      ["left", "right"].map(async (word) => {
        const run = await promisify(execFile)(BUN_RUNTIME, [entry, word], options);
        return [run.stdout, run.stderr];
      }),
    );
    expect(starts).toEqual([
      [output("one", true, "left"), ""],
      [output("one", true, "right"), ""],
    ]);
    expect(launch(["home"]).stdout).toBe(output("one", true, "home", kit));
    expect(launch(["home"], { DOCKS_KIT_HOME: root }).stdout).toBe(
      output("one", true, "home", root),
    );
    const first = programs();
    expect(first).toHaveLength(1);
    const path = join(kit, first[0]);
    const installed = statSync(path, { bigint: true });
    expect(launch(["mutate"])).toEqual({
      status: 37,
      stdout: output("one", true, "mutate"),
      stderr: "failed after write\n",
    });
    expect(readFileSync(join(root, "events"), "utf8")).toBe("write\n");
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(installed.mtimeNs);
    expect(launch(["update", "--no-sync"]).stdout).toBe(
      output("one", false, "update", "--no-sync"),
    );
    expect(launch(["opt-out"], { DOCKS_KIT_NATIVE: "0" }).stdout).toBe(
      output("one", false, "opt-out"),
    );

    for (const [option, value] of [
      ["BUN_INSPECT", "127.0.0.1:0"],
      ["BUN_OPTIONS", "--no-install"],
      ["NODE_OPTIONS", "--no-warnings"],
    ]) {
      expect.soft(launch([option, "two words"], { [option]: value }), option).toEqual({
        status: 0,
        stdout: output("one", false, option, "two words"),
        stderr: "",
      });
    }

    if (process.platform !== "win32") {
      for (const [target, mode] of [
        [dirname(entry), 0o770],
        [path, 0o640],
      ] as const) {
        const original = statSync(target).mode & 0o777;
        chmodSync(target, mode);
        try {
          expect.soft(launch(["shared"]), target).toEqual({
            status: 0,
            stdout: output("one", false, "shared"),
            stderr: "",
          });
        } finally {
          chmodSync(target, original);
        }
        expect(launch(["restored"]).stdout).toBe(output("one", true, "restored"));
      }
    }

    const wizard = launch(["--wizard"]);
    writeFileSync(
      join(root, "preload.ts"),
      'process.on("exit", () => console.log("preload exit"));',
    );
    writeFileSync(join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    const preloaded = launch(["with-preload"]);
    writeFileSync(join(root, "bunfig.toml"), "");
    expect([wizard, preloaded]).toEqual([
      { status: 0, stdout: output("one", false, "--wizard"), stderr: "" },
      { status: 0, stdout: output("one", false, "with-preload") + "preload exit\n", stderr: "" },
    ]);

    writeFileSync(join(dirname(bundle), "runtime-only.js"), "export {};");
    writeFileSync(bundle, `import "./runtime-only.js";\n${command("fallback")}`);
    expect(launch(["mutate"])).toEqual({
      status: 37,
      stdout: output("fallback", false, "mutate"),
      stderr: "failed after write\n",
    });
    expect(readFileSync(join(root, "events"), "utf8")).toBe("write\nwrite\n");
    expect(programs()).toEqual(first);
    expect(readdirSync(dirname(entry)).filter((name) => name.startsWith(".compile-"))).toEqual([]);

    const finished = spawnSync(BUN_RUNTIME, ["-e", "0"], options);
    expect(finished.status).toBe(0);
    const stage = (pid: number) => {
      const dir = mkdtempSync(join(dirname(entry), `.compile-${pid}-`));
      writeFileSync(join(dir, "docks-kit.js"), "partial");
      return dir;
    };
    const interruptedPeer = stage(finished.pid);
    writeFileSync(join(interruptedPeer, "program.aot"), "partial");
    writeFileSync(bundle, command("one"));
    expect(launch(["cached"]).stdout).toBe(output("one", true, "cached"));
    expect(existsSync(interruptedPeer)).toBe(false);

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
    expect(launch(["warm"]).stdout).toBe(output("two", true, "warm"));
    expect(existsSync(abandoned)).toBe(false);
    expect(existsSync(unpublished)).toBe(false);
    expect(readFileSync(join(active, "docks-kit.js"), "utf8")).toBe("partial");
    expect(readFileSync(join(unrelated, "other"), "utf8")).toBe("keep");
    expect(readFileSync(join(unrelated, "docks-kit.js"), "utf8")).toBe("partial");
    expect(readFileSync(join(redirected, "docks-kit.js"), "utf8")).toBe("keep");
    expect(existsSync(malformed)).toBe(true);
    expect(existsSync(shared)).toBe(process.platform !== "win32");
    const replacement = programs().filter((p) => p !== first[0]);
    expect(replacement).toHaveLength(1);
    const next = join(kit, replacement[0]);
    const moved = join(root, "outside");
    renameSync(dirname(next), moved);
    symlinkSync(moved, dirname(next), "junction");
    expect(launch(["redirect"]).stdout).toBe(output("two", false, "redirect"));

    writeFileSync(bundle, command("one"));
    const bytes = readFileSync(path);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(path, bytes);
    expect(launch(["damaged"])).toEqual({
      status: 0,
      stdout: output("one", false, "damaged"),
      stderr: "",
    });
  },
  SPAWN_TIMEOUT_MS,
);

it(
  "waits for interrupt cleanup through the installed shim in both modes",
  () => {
    const root = tempDir("native interrupt-");
    const pkg = join(root, "pkg");
    const env = {
      ...nativeTestEnv(),
      HOME: root,
      USERPROFILE: root,
      BUN_INSTALL_CACHE_DIR: join(root, "cache"),
    };
    const options = { cwd: root, env, timeout: SPAWN_TIMEOUT_MS, encoding: "utf8" } as const;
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
    const install = spawnSync(BUN_RUNTIME, ["install", "--ignore-scripts"], options);
    expect(install.status, install.stderr).toBe(0);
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
    const result = spawnSync(BUN_RUNTIME, ["-e", driver], options);
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/), result.stderr).toEqual([
      "javascript 130 true true",
      "native 130 true true",
    ]);
  },
  SPAWN_TIMEOUT_MS,
);
