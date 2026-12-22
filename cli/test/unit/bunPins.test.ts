import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Predicate } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const BUN_PINS = join(REPO_DIR, "cli", "scripts", "bun-pins.ts");
const PINNED_SCRIPTS = ["docks-kit", "install.sh", "docks-kit.ps1", "install.ps1"];
const HOSTS_DIR = join("cli", "src", "engine-native", "os");
const HOSTS_DATA = join(HOSTS_DIR, "targets.json");

let root: string;

function run(...flags: ReadonlyArray<string>) {
  return spawnSync("bun", [BUN_PINS, ...flags, "--source-root", root], {
    encoding: "utf8",
  });
}

const check = () => run("--check");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "docks-bun-pins-"));
  mkdirSync(join(root, "SoT"));
  cpSync(join(REPO_DIR, "SoT", "toolchain.json"), join(root, "SoT", "toolchain.json"));
  for (const script of PINNED_SCRIPTS) cpSync(join(REPO_DIR, script), join(root, script));
  mkdirSync(join(root, HOSTS_DIR), { recursive: true });
  cpSync(join(REPO_DIR, HOSTS_DATA), join(root, HOSTS_DATA));
});

function rootFiles(): ReadonlyMap<string, string> {
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, readFileSync(path).toString("base64")];
      }),
  );
}

function hostData(): Array<Record<string, unknown>> {
  const targets: unknown = JSON.parse(readFileSync(join(root, HOSTS_DATA), "utf8"));
  if (!Array.isArray(targets) || !targets.every(Predicate.isObject)) {
    throw new Error(`${HOSTS_DATA} must contain an array of objects`);
  }
  return targets;
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const TOOLCHAIN = "SoT/toolchain.json";
const HOSTS = "cli/src/engine-native/os/targets.json";
const DARWIN_X64 = {
  id: "darwin-x64",
  platform: "darwin",
  arch: "x64",
  unameKeys: ["Darwin-x86_64"],
  processorArchitectures: [],
};

describe("generated blocks of the launchers and installers", () => {
  it("passes --check for the scripts of the checkout", () => {
    const result = check();

    expect(result.status, result.stderr).toBe(0);
  });

  it("reads the host matrix of the selected root: one more target there fails --check and the writer renders it", () => {
    const targets = hostData();
    targets.splice(3, 0, DARWIN_X64);
    writeFileSync(join(root, HOSTS_DATA), JSON.stringify(targets));

    const stale = check();

    expect(stale.status).toBe(1);
    expect(stale.stderr.trim().split("\n")).toEqual(
      PINNED_SCRIPTS.map(
        (script) =>
          `the host matrix of ${script} differs from ${HOSTS}; run bun cli/scripts/bun-pins.ts with the same --source-root and without --check`,
      ),
    );
    expect(run().status).toBe(0);
    expect(readFileSync(join(root, "docks-kit"), "utf8")).toContain(
      "  Linux-x86_64 | Linux-aarch64 | Darwin-arm64 | Darwin-x86_64) ;;",
    );
    expect(readFileSync(join(root, "install.ps1"), "utf8")).toContain(
      "docks-kit supports Linux on x64 and arm64, macOS on arm64 and x64, and Windows on x64.",
    );
    expect(check().status).toBe(0);
  });

  const entry = (change: Readonly<Record<string, unknown>>, drop?: string) => {
    const changed: Record<string, unknown> = { ...DARWIN_X64, ...change };
    if (drop !== undefined) delete changed[drop];
    return (targets: Array<Record<string, unknown>>) => JSON.stringify([...targets, changed]);
  };
  const INVALID: ReadonlyArray<{
    readonly label: string;
    readonly data: (targets: Array<Record<string, unknown>>) => string | undefined;
    readonly problem: (path: string) => string;
  }> = [
    {
      label: "a missing file",
      data: () => undefined,
      problem: (path) => `${path} is missing; it holds the host matrix`,
    },
    {
      label: "a file that is not JSON",
      data: () => "[{",
      problem: (path) => `${path} is not JSON: `,
    },
    {
      label: "an object",
      data: () => "{}",
      problem: (path) => `${path}: the host matrix is not a non-empty array`,
    },
    {
      label: "an empty array",
      data: () => "[]",
      problem: (path) => `${path}: the host matrix is not a non-empty array`,
    },
    {
      label: "an entry without arch",
      data: entry({}, "arch"),
      problem: (path) => `${path}: entry 4 has no arch field`,
    },
    {
      label: "an entry with an unknown field",
      data: entry({ os: "macOS" }),
      problem: (path) => `${path}: entry 4 has the unknown field "os"`,
    },
    {
      label: "an unknown platform",
      data: entry({ platform: "freebsd", id: "freebsd-x64" }),
      problem: (path) =>
        `${path}: entry 4 has the platform "freebsd", not one of linux, darwin, windows`,
    },
    {
      label: "an id that is not platform-arch",
      data: entry({ id: "mac" }),
      problem: (path) => `${path}: entry 4 has the id "mac", not "darwin-x64"`,
    },
    {
      label: "a quote in a uname key",
      data: entry({ unameKeys: ['Darwin-x86_64"; touch pwned; "'] }),
      problem: (path) =>
        `${path}: entry 4 has the unameKeys value "Darwin-x86_64\\"; touch pwned; \\"", which does not match ^[A-Za-z0-9_]+-[A-Za-z0-9_]+$`,
    },
    {
      label: "a command substitution in a uname key",
      data: entry({ unameKeys: ["Darwin-$(id)"] }),
      problem: (path) =>
        `${path}: entry 4 has the unameKeys value "Darwin-$(id)", which does not match ^[A-Za-z0-9_]+-[A-Za-z0-9_]+$`,
    },
    {
      label: "a newline in a uname key",
      data: entry({ unameKeys: ["Darwin-x86_64\n*"] }),
      problem: (path) =>
        `${path}: entry 4 has the unameKeys value "Darwin-x86_64\\n*", which does not match ^[A-Za-z0-9_]+-[A-Za-z0-9_]+$`,
    },
    {
      label: "a backtick in a processor architecture",
      data: entry({
        platform: "windows",
        id: "windows-x64",
        unameKeys: [],
        processorArchitectures: ["AMD64`whoami`"],
      }),
      problem: (path) =>
        `${path}: entry 4 has the processorArchitectures value "AMD64\`whoami\`", which does not match ^[A-Za-z0-9_]+$`,
    },
    {
      label: "a uname key on windows",
      data: entry({
        platform: "windows",
        id: "windows-arm64",
        arch: "arm64",
        processorArchitectures: ["ARM64"],
      }),
      problem: (path) =>
        `${path}: entry 4 on windows needs processorArchitectures and no unameKeys`,
    },
    {
      label: "a repeated target",
      data: (targets) => JSON.stringify([...targets, targets[0]]),
      problem: (path) => `${path}: the host matrix repeats the target linux-x64`,
    },
    {
      label: "only Windows targets",
      data: (targets) =>
        JSON.stringify(targets.filter((target) => target["platform"] === "windows")),
      problem: (path) =>
        `${path}: the host matrix has no target with uname keys; docks-kit and install.sh need one`,
    },
    {
      label: "no Windows target",
      data: (targets) =>
        JSON.stringify(targets.filter((target) => target["platform"] !== "windows")),
      problem: (path) =>
        `${path}: the host matrix has no Windows target; docks-kit.ps1 and install.ps1 need one`,
    },
  ];

  it.each(
    INVALID.flatMap((invalid) =>
      (["--check", "the writer"] as const).map((mode) => ({ ...invalid, mode })),
    ),
  )("refuses $label with $mode and changes no file", ({ data, problem, mode }) => {
    const path = join(root, HOSTS_DATA);
    const text = data(hostData());
    if (text === undefined) rmSync(path);
    else writeFileSync(path, text);
    const before = rootFiles();

    const result = mode === "--check" ? check() : run();

    expect(result.status).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith(problem(path)), result.stderr).toBe(true);
    if (!problem(path).endsWith(": ")) expect(lines[0]).toBe(problem(path));
    expect(rootFiles()).toEqual(before);
  });

  it.each([
    { label: "a passing root", stale: false, status: 0 },
    { label: "a failing root", stale: true, status: 1 },
  ])("changes no file of $label with --check", ({ stale, status }) => {
    if (stale) {
      const launcher = join(root, "docks-kit");
      writeFileSync(
        launcher,
        readFileSync(launcher, "utf8").replace("Darwin-arm64)", "Darwin-x86_64)"),
      );
    }
    const before = rootFiles();

    expect(check().status).toBe(status);
    expect(rootFiles()).toEqual(before);
  });

  it("runs no code of the selected root", () => {
    const marker = join(root, "loaded-marker");
    writeFileSync(
      join(root, HOSTS_DIR, "targets.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded");\nexport const HOST_TARGETS = [];\n`,
    );

    const checked = check();
    expect(existsSync(marker), "--check ran targets.ts of the root").toBe(false);
    expect(checked.status, checked.stderr).toBe(0);
    const written = run();
    expect(existsSync(marker), "the writer ran targets.ts of the root").toBe(false);
    expect(written.status, written.stderr).toBe(0);
  });

  it.each([
    ["docks-kit", "Bun pin", TOOLCHAIN, /BUN_PIN="[^"]+"/, 'BUN_PIN="0.0.0"'],
    ["docks-kit", "Bun floor", TOOLCHAIN, /BUN_FLOOR="[^"]+"/, 'BUN_FLOOR="0.0.0"'],
    ["docks-kit.ps1", "Bun pin", TOOLCHAIN, /\$BunPin = "[^"]+"/, '$BunPin = "0.0.0"'],
    ["docks-kit.ps1", "Bun floor", TOOLCHAIN, /\$BunFloor = "[^"]+"/, '$BunFloor = "0.0.0"'],
    ["install.sh", "Bun pin", TOOLCHAIN, /BUN_PIN="[^"]+"/, 'BUN_PIN="0.0.0"'],
    ["install.sh", "Bun floor", TOOLCHAIN, /BUN_FLOOR="[^"]+"/, 'BUN_FLOOR="0.0.0"'],
    ["install.ps1", "Bun pin", TOOLCHAIN, /\$BunPin = "[^"]+"/, '$BunPin = "0.0.0"'],
    ["install.ps1", "Bun floor", TOOLCHAIN, /\$BunFloor = "[^"]+"/, '$BunFloor = "0.0.0"'],
    ["docks-kit", "host matrix", HOSTS, / \| Darwin-arm64\)/, ") Darwin-x86_64)"],
    ["install.sh", "host matrix", HOSTS, /\|Linux-aarch64/, ""],
    ["docks-kit.ps1", "host matrix", HOSTS, /'AMD64' \{ \}/, "'ARM64' { }"],
    ["install.ps1", "host matrix", HOSTS, /macOS on arm64, /, ""],
  ] as const)(
    "fails --check when a hand edit changes the %s %s block",
    (script, name, source, assignment, replacement) => {
      const path = join(root, script);
      const original = readFileSync(path, "utf8");
      const modified = original.replace(assignment, replacement);
      if (modified === original) throw new Error(`${script} has no matching Bun assignment`);
      writeFileSync(path, modified);

      const result = check();

      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(
        `the ${name} of ${script} differs from ${source}; run bun cli/scripts/bun-pins.ts with the same --source-root and without --check`,
      );
    },
  );

  it.each([
    ["docks-kit", "BUN PIN", "--check"],
    ["docks-kit", "BUN FLOOR", "--check"],
    ["docks-kit.ps1", "BUN PIN", "--check"],
    ["docks-kit.ps1", "BUN FLOOR", "--check"],
    ["install.sh", "BUN PIN", "--check"],
    ["install.sh", "BUN FLOOR", "--check"],
    ["install.ps1", "BUN PIN", "--check"],
    ["install.ps1", "BUN FLOOR", "--check"],
    ["install.sh", "BUN PIN", "the writer"],
    ["install.sh", "BUN FLOOR", "the writer"],
    ["install.ps1", "BUN FLOOR", "the writer"],
    ["docks-kit.ps1", "BUN FLOOR", "the writer"],
    ["docks-kit", "HOSTS", "--check"],
    ["install.ps1", "HOSTS", "the writer"],
  ] as const)(
    "refuses a second generated block in %s (%s) with %s and writes no file",
    (script, kind, mode) => {
      const path = join(root, script);
      const start = `# BEGIN GENERATED ${kind}`;
      const end = `# END GENERATED ${kind}`;
      const original = readFileSync(path, "utf8");
      const block = original.slice(original.indexOf(start), original.indexOf(end) + end.length);
      const doubled = `${original}\n${block.replace(/"[^"]+"/, '"0.0.0"')}\n`;
      writeFileSync(path, doubled);

      const result = mode === "--check" ? check() : run();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${script} holds more than one ${start} marker`);
      expect(readFileSync(path, "utf8")).toBe(doubled);
    },
  );
});
