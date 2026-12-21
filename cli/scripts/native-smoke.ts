import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { version } from "../../package.json" with { type: "json" };

export function nativeSmoke(binary: string, cwd: string): void {
  const env = { ...process.env };
  delete env.BUN_OPTIONS;
  delete env.NODE_OPTIONS;
  delete env.DOCKS_KIT_HOME;
  delete env.DOCKS_KIT_NATIVE;
  const run = (args: readonly string[], mode?: string) => {
    const result = spawnSync(binary, args, {
      cwd,
      env: mode === undefined ? env : { ...env, DOCKS_KIT_NATIVE: mode },
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const start = performance.now();
  const first = run(["--help"], "trace");
  const elapsed = performance.now() - start;
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes("docks-kit <subcommand> [flags]"));
  assert.equal(first.stderr, "docks-kit: compiled\n");
  console.log(`native-smoke: first installed --help ${elapsed.toFixed(1)} ms`);
  const help = { ...first, stderr: "" };
  assert.deepEqual(run(["--help"]), help);
  assert.deepEqual(run(["--help"], "0"), help);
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
  const [binary, cwd] = process.argv.slice(2);
  assert.ok(binary && cwd, "Pass the installed command and an unrelated working directory");
  nativeSmoke(binary, cwd);
}
