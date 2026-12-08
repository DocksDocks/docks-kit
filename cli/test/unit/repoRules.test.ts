/**
 * Repository rules that used to live as prose in AGENTS.md. Each failure
 * message states the rule and the fix, so the rule reaches an agent only when
 * a change breaks it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { OMP_RETIRED_KEYS, OMP_RETIRED_VALUES } from "../../src/engine-native/ompRemovals";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

/** Every file under `dir` (repository-relative) whose name `keep` accepts. */
function filesUnder(dir: string, keep: (name: string) => boolean): Array<string> {
  const found: Array<string> = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(join(REPO, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (keep(entry.name)) found.push(path);
    }
  };
  walk(dir);
  return found.sort();
}

/** The lines of `text` that are not shell comments, with their 1-based numbers. */
function codeLines(text: string): Array<[number, string]> {
  return text
    .split("\n")
    .map((line, index): [number, string] => [index + 1, line])
    .filter(([, line]) => !line.trimStart().startsWith("#"));
}

const manifest = JSON.parse(read("package.json")) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

describe("supply chain", () => {
  it("pins every third-party action to a commit SHA", () => {
    const files = [
      ...filesUnder(".github/workflows", (name) => /\.ya?ml$/.test(name)),
      ...filesUnder(".github/actions", (name) => /^action\.ya?ml$/.test(name)),
    ];
    const floating: Array<string> = [];
    for (const file of files) {
      for (const [line, text] of codeLines(read(file))) {
        const match = /^\s*(?:-\s*)?uses:\s*["']?([^"'\s#]+)/.exec(text);
        const ref = match?.[1];
        if (ref === undefined || ref.startsWith("./")) continue;
        if (!/@[0-9a-f]{40}$/.test(ref)) floating.push(`${file}:${line} ${ref}`);
      }
    }
    expect(
      floating,
      "pin each action to a full commit SHA and keep the tag in a comment (`uses: owner/action@<sha> # vN`); a mutable tag lets upstream change the code that CI runs",
    ).toEqual([]);
  });

  it("installs only the kit itself at @latest", () => {
    const files = [
      "install.sh",
      "install.ps1",
      "docks-kit",
      "docks-kit.ps1",
      ...filesUnder(".github", () => true),
      ...filesUnder("cli/scripts", (name) => name.endsWith(".ts") || name.endsWith(".sh")),
      ...filesUnder("cli/src", (name) => name.endsWith(".ts")).filter(
        (file) => !file.startsWith(join("cli", "src", "generated")),
      ),
    ];
    const floating: Array<string> = [];
    for (const file of files) {
      for (const match of read(file).matchAll(/([A-Za-z0-9@._/-]+)@latest\b/g)) {
        if (match[1] !== "docks-kit") floating.push(`${file}: ${match[0]}`);
      }
    }
    expect(
      floating,
      "pin third-party installs to the verified version in SoT/toolchain.json; only `docks-kit@latest` may float, so the global installer always gets the newest kit",
    ).toEqual([]);
  });

  it("moves the three Effect packages in one lockstep version", () => {
    const versions = ["effect", "@effect/platform-bun", "@effect/platform-node-shared"].map(
      (name) => `${name}=${manifest.dependencies[name] ?? "missing"}`,
    );
    const distinct = new Set(versions.map((entry) => entry.split("=")[1]));
    expect(
      distinct.size,
      `set effect, @effect/platform-bun, and @effect/platform-node-shared to one version in one commit, then run \`bun run smoke:package\` (${versions.join(", ")})`,
    ).toBe(1);
  });

  it("pins every development dependency exactly", () => {
    const ranged = Object.entries(manifest.devDependencies)
      .filter(([, version]) => !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
      .map(([name, version]) => `${name}@${version}`);
    expect(
      ranged,
      "pin each devDependency to an exact version; build:bundle inlines what the CLI imports, so a range would change the published bundle without a commit",
    ).toEqual([]);
  });

  it("does not bring back the retired Effect 3 packages", () => {
    const names = [...Object.keys(manifest.dependencies), ...Object.keys(manifest.devDependencies)];
    expect(
      names.filter((name) => name === "@effect/cli" || name === "@effect/platform"),
      "the CLI uses effect/cli and @effect/platform-bun of Effect 4; @effect/cli and @effect/platform are Effect 3 packages",
    ).toEqual([]);
  });

  it("resolves vitest and vite at or above their advisory floors", () => {
    const lock = read("bun.lock");
    const floors: ReadonlyArray<readonly [string, string, string]> = [
      ["vitest", "5.0.3", "GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp, GHSA-82fw-gwwq-j7x9"],
      ["vite", "7.3.7", "the launch-editor and server.fs.allow advisories up to 7.3.6"],
    ];
    const below: Array<string> = [];
    for (const [name, floor, advisories] of floors) {
      const resolved = new RegExp(`"${name}": \\["${name}@(\\d+\\.\\d+\\.\\d+)`).exec(lock)?.[1];
      if (resolved === undefined || compareVersions(resolved, floor) < 0) {
        below.push(`${name}@${resolved ?? "unresolved"} < ${floor} (${advisories})`);
      }
    }
    expect(below, "raise the pin in package.json and run bun install").toEqual([]);
  });
});

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

describe("POSIX launcher and installer", () => {
  for (const file of ["docks-kit", "install.sh"]) {
    it(`${file} runs in strict mode, uses [[ ]] tests, and pipes nothing into a shell`, () => {
      const text = read(file);
      const firstCommand = codeLines(text).find(([, line]) => line.trim() !== "")?.[1];
      expect(firstCommand, `${file}: start with \`set -euo pipefail\``).toBe("set -euo pipefail");
      const faults: Array<string> = [];
      for (const [line, code] of codeLines(text)) {
        if (/(?:^|[;&|(!]|\b(?:if|while|until|then|do|else))\s*\[\s/.test(code)) {
          faults.push(`${file}:${line} uses [ ]; write [[ ]]`);
        }
        if (/\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/.test(code)) {
          faults.push(`${file}:${line} pipes into a shell; download to a file, then run it`);
        }
      }
      expect(faults).toEqual([]);
    });
  }
});

/** The import specifiers of a TypeScript file, static and dynamic. */
function importSpecifiers(text: string): Array<string> {
  const specifiers: Array<string> = [];
  for (const match of text.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g,
  )) {
    specifiers.push(match[1] ?? "");
  }
  return specifiers;
}

describe("source boundaries", () => {
  it("keeps cli/talk and cli/src apart", () => {
    const crossings: Array<string> = [];
    const check = (from: string, forbidden: string): void => {
      for (const file of filesUnder(from, (name) => /\.tsx?$/.test(name))) {
        for (const specifier of importSpecifiers(read(file))) {
          if (!specifier.startsWith(".")) continue;
          const target = relative(REPO, resolve(REPO, dirname(file), specifier));
          if (target === forbidden || target.startsWith(`${forbidden}/`)) {
            crossings.push(`${file} imports ${specifier}`);
          }
        }
      }
    };
    check(join("cli", "talk"), join("cli", "src"));
    check(join("cli", "src"), join("cli", "talk"));
    expect(
      crossings,
      "cli/talk runs inside omp as the talk.js bundle and cli/src runs as the CLI; neither may import the other",
    ).toEqual([]);
  });
});

describe("context tree", () => {
  it("routes every nested AGENTS.md from the root table, and only those", () => {
    const tracked = execFileSync("git", ["ls-files", "-z", "--", "*AGENTS.md"], {
      cwd: REPO,
      encoding: "utf8",
    })
      .split("\0")
      .filter((path) => path.endsWith("AGENTS.md") && path !== "AGENTS.md")
      // The SoT copy deploys to the omp agent folder; it is no node of this tree.
      .filter((path) => path !== "SoT/.omp/AGENTS.md")
      .sort();
    const section = /^## Context tree\n([\s\S]*?)(?=^## )/m.exec(read("AGENTS.md"))?.[1] ?? "";
    const routed = [...section.matchAll(/^\|\s*`([^`]+AGENTS\.md)`\s*\|/gm)]
      .map((match) => match[1] ?? "")
      .sort();
    expect(
      routed,
      "list each nested AGENTS.md once in the root `## Context tree` table, and remove the row of a deleted node",
    ).toEqual(tracked);
  });
});

describe("shipped prompt text", () => {
  /** Files whose text omp puts into the cached prompt prefix of every user session. */
  const promptFiles = [
    "SoT/.omp/AGENTS.md",
    ...filesUnder("SoT/.omp/plugin/rules", (name) => name.endsWith(".md")),
    ...filesUnder("SoT/.omp/plugin/agents", (name) => name.endsWith(".md")),
    ...filesUnder("SoT/.omp/plugin/commands", (name) => name.endsWith(".md")),
  ];

  /** The `description:` line of each shipped skill; omp lists it in every session. */
  function skillDescriptions(): Array<[string, string]> {
    return filesUnder("SoT/.omp/plugin/skills", (name) => name === "SKILL.md").map(
      (file): [string, string] => [file, /^description:\s*(.*)$/m.exec(read(file))?.[1] ?? ""],
    );
  }

  const BANNED: ReadonlyArray<readonly [RegExp, string]> = [
    [/\b20\d\d-\d\d-\d\d\b/, "a date"],
    [/\b\d\d:\d\d:\d\d\b/, "a time"],
    [/^\s*Sources?:/im, "a source citation"],
    [/Distilled from|captured (?:on|at)\b/i, "a provenance note"],
    [/https?:\/\//, "a URL"],
  ];

  it("holds rules only: no dates, times, citations, provenance, or URLs", () => {
    const faults: Array<string> = [];
    const scan = (where: string, text: string): void => {
      for (const [pattern, kind] of BANNED) {
        if (pattern.test(text)) faults.push(`${where}: ${kind}`);
      }
    };
    for (const file of promptFiles) {
      // A rule's frontmatter holds its trigger condition, which is code.
      scan(file, read(file).replace(/^---\n[\s\S]*?\n---\n/, ""));
    }
    for (const [file, description] of skillDescriptions()) scan(`${file} description`, description);
    expect(
      faults,
      "these files load into the cached prompt of every session: put provenance in CHANGELOG.md or a commit message, and keep mutable values such as dates out so the cache stays warm",
    ).toEqual([]);
  });
});

describe("omp SoT", () => {
  const config = parse(read("SoT/.omp/config.yml")) as Record<string, unknown>;

  /** Every leaf path of a YAML mapping; a sequence or a scalar is one leaf. */
  function leafPaths(node: unknown, prefix = ""): Array<string> {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return [prefix];
    return Object.entries(node).flatMap(([key, value]) =>
      leafPaths(value, prefix === "" ? key : `${prefix}.${key}`),
    );
  }

  it("retires every config key that the SoT stops shipping", () => {
    const ledgerFile = "cli/test/fixtures/omp-config-shipped-keys.json";
    const ledger = new Set(JSON.parse(read(ledgerFile)) as Array<string>);
    // OMP_RETIRED_BASH_RULES owns the removal of bash.patterns rules.
    const shipped = leafPaths(config).filter((path) => path !== "bash.patterns");
    const retired = new Set([...OMP_RETIRED_VALUES.map(([path]) => path), ...OMP_RETIRED_KEYS]);

    expect(
      shipped.filter((path) => !ledger.has(path)),
      `add each new SoT/.omp/config.yml key to ${ledgerFile}, the list of every key the kit has shipped`,
    ).toEqual([]);
    const current = new Set(shipped);
    expect(
      [...ledger].filter((path) => !current.has(path) && !retired.has(path)),
      "SoT/.omp/config.yml no longer ships these keys, and the merge is additive, so deployed copies keep them: add [key, last shipped value] to OMP_RETIRED_VALUES in cli/src/engine-native/ompRemovals.ts (prune while the user has not changed it), or the key to OMP_RETIRED_KEYS (prune at any value)",
    ).toEqual([]);
  });

  it("documents every model that a role or a retry chain uses in the omp-models topic", () => {
    const roles = Object.values((config["modelRoles"] ?? {}) as Record<string, string>);
    const chains = Object.values(
      ((config["retry"] as Record<string, unknown> | undefined)?.["fallbackChains"] ??
        {}) as Record<string, Array<string>>,
    ).flat();
    const models = new Set(
      [...roles, ...chains]
        .filter((selector) => !selector.startsWith("web/"))
        .map((selector) => selector.replace(/:[a-z]+$/, "").split("/")[1] ?? selector),
    );
    const topic = read("cli/docs/omp-models.md");
    expect(
      [...models].filter((model) => !topic.includes(model)).sort(),
      "a role change updates cli/docs/omp-models.md in the same commit: add the Artificial Analysis rows of the model at high and xhigh, with the index version and the capture date",
    ).toEqual([]);
  });
});

describe("tests", () => {
  // A literal PID names a process that the test does not own: PID 1 is init on Linux, launchd on macOS, no
  // process on Windows, and the test runner itself in some containers.
  it("signals no real process by a literal id", () => {
    const files = [
      ...filesUnder("cli/test", (name) => /\.test\.tsx?$/.test(name)),
      ...filesUnder(".agents/skills", (name) => /\.test\.m?[jt]s$/.test(name)),
    ];
    const faults = files.filter((file) => {
      const text = read(file);
      const literal =
        /\bprocess\.kill\(\s*\d+\s*[,)]|\b(?:processExited|hasExited)\(\s*\d+\s*\)/.test(text);
      return literal && !/spyOn\(\s*process\s*,\s*["']kill["']\s*\)/.test(text);
    });
    expect(
      faults,
      'stub process.kill (vi.spyOn(process, "kill")) or signal a child process that the test starts; a literal PID is no portable foreign process',
    ).toEqual([]);
  });
});

describe("vendored text", () => {
  it("keeps the vendored unslop skill byte for byte", () => {
    const hashes = Object.fromEntries(
      ["SKILL.md", "LICENSE"].map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(REPO, ".agents", "skills", "unslop", name)))
          .digest("hex"),
      ]),
    );
    expect(
      hashes,
      "never edit .agents/skills/unslop: a maintainer refreshes it with `npx skills@1.7.0 add cursor/plugins -s unslop -y -a universal` and updates these hashes in the same commit",
    ).toEqual({
      "SKILL.md": "181883e539caec8258ec9129e3ba5f133409144a2cbf2aa361158ab94cfc3441",
      LICENSE: "bc957ca6bee02792566a1a028d105e02e247c6e77cf057061674273da77b200e",
    });
  });
});
