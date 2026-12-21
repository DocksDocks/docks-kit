import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../package.json" with { type: "json" };

export function nativeTestEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.BUN_OPTIONS;
  delete env.NODE_OPTIONS;
  delete env.BUN_INSPECT;
  delete env.DOCKS_KIT_HOME;
  delete env.DOCKS_KIT_NATIVE;
  return env;
}

export function nativeSmoke(binary: string, cwd: string, kit: string): void {
  const env = nativeTestEnv();
  const run = (args: readonly string[], mode?: string) => {
    const result = spawnSync(binary, args, {
      cwd,
      env: mode === undefined ? env : { ...env, DOCKS_KIT_NATIVE: mode },
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const programs = () =>
    readdirSync(kit, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".aot"));
  const help = run(["--help"], "0");
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes("docks-kit <subcommand> [flags]"));
  assert.equal(help.stderr, "");
  assert.deepEqual(programs(), [], "Forced JavaScript must leave the installation uncompiled");

  const start = performance.now();
  const first = run(["--help"]);
  const elapsed = performance.now() - start;
  assert.deepEqual(first, help);
  const compiled = programs();
  assert.equal(compiled.length, 1, "Default startup must compile the installed command");
  assert.deepEqual(run(["--help"], "trace"), { ...help, stderr: "docks-kit: compiled\n" });
  console.log(`native-smoke: first default --help ${elapsed.toFixed(1)} ms`);
  console.log(`native-smoke: compiled program: ${Bun.file(join(kit, compiled[0])).size} bytes`);
  for (const [args, status] of [
    [["--version"], 0],
    [["--fast", "--ultrafast"], 2],
  ] as const) {
    const fallback = run(args, "0");
    assert.equal(fallback.status, status, fallback.stderr);
    if (status === 0) {
      assert.equal(fallback.stdout, `${version}\n`);
      assert.equal(fallback.stderr, "");
    } else {
      assert.ok(fallback.stderr.includes("Pass either --fast or --ultrafast, not both"));
    }
    assert.deepEqual(run(args), fallback);
    assert.deepEqual(run(args, "trace"), {
      ...fallback,
      stderr: `docks-kit: compiled\n${fallback.stderr}`,
    });
  }
  console.log(`native-smoke: ${process.platform}-${process.arch} compiled and fallback passed`);
}

if (import.meta.main) {
  const [binary, cwd, kit] = process.argv.slice(2);
  assert.ok(binary && cwd && kit, "Pass the installed command, working directory and package root");
  nativeSmoke(binary, cwd, kit);
}
