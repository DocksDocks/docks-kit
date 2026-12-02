/** Run with Bun after changing the compiler, Vitest or their package scripts. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import manifest from "../../package.json" with { type: "json" };

const checkout = resolve(import.meta.dirname, "../..");
const tests = ["alpha", "beta"] as const;
type TestName = (typeof tests)[number];
const scripts = ["check:types", "test:changed", "test:since"] as const;

function prove(root: string): void {
  const fromCheckout = relative(realpathSync(checkout), root);
  assert(
    isAbsolute(fromCheckout) || fromCheckout === ".." || fromCheckout.startsWith(`..${sep}`),
    "Set TMPDIR or TEMP outside the checkout",
  );
  const repo = join(root, "repo");
  const marks = join(root, "ran");
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(?:GIT_|VITEST|BUN_OPTIONS$|NODE_OPTIONS$)/i.test(key),
      ),
    ),
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  writeFileSync(
    env.GIT_CONFIG_GLOBAL,
    "[user]\n name = CI proof\n email = fixture@example.invalid\n[init]\n defaultBranch = main\n",
  );

  function write(path: string, text: string): void {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  function run(binary: string, args: string[], pass = true): string {
    const { error, stdout, stderr, status, signal } = spawnSync(binary, args, {
      cwd: repo,
      env,
      encoding: "utf8",
    });
    if (error) throw error;
    const output = `${stdout}\n${stderr}`.trim();
    assert(
      status !== null && (status === 0) === pass,
      `${args.join(" ")}: exit ${status ?? signal}\n${output}`,
    );
    return output;
  }
  for (const name of scripts)
    assert.equal(typeof manifest.scripts[name], "string", `Missing script: ${name}`);
  write(
    "package.json",
    JSON.stringify({
      private: true,
      type: "module",
      scripts: Object.fromEntries(scripts.map((name) => [name, manifest.scripts[name]])),
    }),
  );
  write(".gitignore", "node_modules/\n");
  mkdirSync(join(repo, "cli"));
  copyFileSync(join(checkout, "cli/tsconfig.json"), join(repo, "cli/tsconfig.json"));
  // Link packages and executables, not Vite's caches. Install nothing in the fixture.
  const modules = join(repo, "node_modules");
  mkdirSync(modules);
  for (const name of readdirSync(join(checkout, "node_modules"))) {
    if (name.startsWith(".") && name !== ".bin") continue;
    const source = realpathSync(join(checkout, "node_modules", name));
    if (statSync(source).isDirectory()) symlinkSync(source, join(modules, name), "junction");
    else copyFileSync(source, join(modules, name));
  }

  const clean = 'import { Effect } from "effect";\nexport const program = Effect.succeed(1);\n';
  for (const [source, diagnostic] of [
    ['export const count: number = "one";', /error TS2322:/],
    [
      'export const failure = Effect.fail(new Error("broken"));',
      /warning TS\d+:.*effect\(globalErrorInEffectFailure\)/,
    ],
    ['Effect.log("dropped");', /error TS\d+:.*effect\(floatingEffect\)/],
  ] as const) {
    write("cli/src/program.ts", clean + source);
    assert.match(run(process.execPath, ["run", "check:types"], false), diagnostic);
  }
  write("cli/src/program.ts", clean);
  run(process.execPath, ["run", "check:types"]);
  console.log(
    "check:types: plain error, Effect warning, Effect error and corrected program passed",
  );

  // The SDK contract: the check package's compiler and configuration reject an incompatible
  // registration. The checkout installs the locked SDK; the fixture links it and installs nothing.
  // Without the lockfile, a frozen install resolves a fresh dependency set, so it must exist first.
  assert(
    existsSync(join(checkout, "cli/sdk-check/bun.lock")),
    "cli/sdk-check/bun.lock is missing, so the SDK install would not be locked",
  );
  const sdkInstall = spawnSync(
    process.execPath,
    ["install", "--frozen-lockfile", "--cwd", join(checkout, "cli/sdk-check")],
    { cwd: checkout, encoding: "utf8" },
  );
  if (sdkInstall.error) throw sdkInstall.error;
  assert.equal(sdkInstall.status, 0, `cli/sdk-check install: ${sdkInstall.stderr}`);
  mkdirSync(join(repo, "cli/sdk-check"));
  copyFileSync(
    join(checkout, "cli/sdk-check/tsconfig.json"),
    join(repo, "cli/sdk-check/tsconfig.json"),
  );
  symlinkSync(
    realpathSync(join(checkout, "cli/sdk-check/node_modules")),
    join(repo, "cli/sdk-check/node_modules"),
    "junction",
  );
  const sdkCheck = ["check", "--no-script", "-b", "-p", "cli/sdk-check"];
  const registration = (value: string) =>
    `import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";\nexport default function witness(pi: ExtensionAPI): void {\n  pi.on("tool_result", async () => ({ additionalContext: ${value} }));\n}\n`;
  write("cli/sdk-check/witness.ts", registration("1"));
  assert.match(run(process.execPath, sdkCheck, false), /TS2769/);
  write("cli/sdk-check/witness.ts", registration('"x"'));
  run(process.execPath, sdkCheck);
  // The later cases see the fixture without the check package.
  rmSync(join(repo, "cli/sdk-check"), { recursive: true });
  console.log(
    "SDK contract: incompatible tool_result registration failed and corrected registration passed in the check package",
  );

  for (const name of tests) {
    write(`lib/${name}.ts`, "export const value = 1;\n");
    write(
      `test/${name}.test.ts`,
      `import { writeFileSync } from 'node:fs';\nimport { expect, test } from 'vitest';\nimport { value } from '../lib/${name}.ts';\ntest('${name}', () => { writeFileSync(${JSON.stringify(join(marks, name))}, ''); expect(value).toBe(1); });\n`,
    );
  }
  function selection(
    script: "test:changed" | "test:since",
    ran: readonly TestName[],
    ref?: string,
    pass = true,
  ): void {
    mkdirSync(marks);
    run(process.execPath, ["run", script, ...(ref ? [ref] : [])], pass);
    assert.deepEqual(
      readdirSync(marks).sort(),
      ran,
      `${script} ${ref ?? ""}: unexpected test selection`,
    );
    rmSync(marks, { recursive: true });
  }
  const git = (...args: string[]) => run("git", args);
  git("init");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  write("lib/alpha.ts", "// committed change\nexport const value = 1;\n");
  git("commit", "-am", "edit alpha");
  selection("test:changed", [], "HEAD");
  selection("test:changed", ["alpha"], base);
  console.log("test:changed: HEAD selects neither test; base selects alpha only");

  const since = (ran: readonly TestName[], pass = true) =>
    selection("test:since", ran, undefined, pass);
  since(tests);
  since([]);
  write("lib/alpha.ts", "export const value = 1;\n");
  since(["alpha"]);
  write("lib/beta.ts", "export const value = 2;\n");
  since(["beta"], false);
  since(["beta"], false);
  write("lib/beta.ts", "export const value = 1;\n");
  since(["beta"]);
  since([]);
  console.log("test:since: cold, unchanged, dependency change, failure, retry and repair passed");
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-ci-tools-")));
try {
  prove(root);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
