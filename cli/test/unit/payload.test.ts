import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payloadTrackingProblems } from "../../scripts/payload-check";
import { validVersion } from "../../src/kitVersion";
import { payloadDisplayPath } from "../../src/payload";
import {
  fileKindProblem,
  lazyPayloadFiles,
  payloadSourcePaths,
  readPayloadFile,
  readPayloadFiles,
} from "../../src/payloadSource";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");

const FIXED_FILES = [
  "SoT/toolchain.json",
  "SoT/.omp/AGENTS.md",
  "SoT/.omp/config.yml",
  "SoT/.omp/mcp.json",
  "SoT/.omp/models.yml",
];
const PLUGIN_FILE = "SoT/.omp/plugin/skills/probe/SKILL.md";

let root: string;

function write(path: string, content: string | Buffer): void {
  const file = join(root, ...path.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "docks-payload-"));
  for (const path of [...FIXED_FILES, PLUGIN_FILE]) write(path, `${path}\n`);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("SoT payload", () => {
  it("reads the fixed files and every nested plugin file with their exact bytes", () => {
    const bytes = Buffer.from("\uFEFF# probe\r\n");
    write(PLUGIN_FILE, bytes);
    write("SoT/.omp/plugin/rules/a.md", "a\n");

    const files = readPayloadFiles(root);

    expect([...files.keys()]).toEqual([...FIXED_FILES, "SoT/.omp/plugin/rules/a.md", PLUGIN_FILE]);
    expect(Buffer.from(files.get(PLUGIN_FILE) ?? "").equals(bytes)).toBe(true);
  });

  it("refuses a plugin file that is not valid UTF-8", () => {
    write("SoT/.omp/plugin/rules/binary.md", Buffer.from([0x23, 0x20, 0xff, 0x0a]));
    expect(() => readPayloadFiles(root)).toThrow(
      "SoT/.omp/plugin/rules/binary.md is not valid UTF-8",
    );
  });

  it("labels payload sources as embedded", () => {
    expect(payloadDisplayPath("SoT/toolchain.json")).toBe("embedded:SoT/toolchain.json");
  });

  it("loads checkout files lazily per path and exposes exact bytes via getBytes", () => {
    const bytes = Buffer.from("\uFEFF# probe\r\n");
    write(PLUGIN_FILE, bytes);
    write("SoT/.omp/plugin/rules/binary.md", Buffer.from([0x23, 0x20, 0xff, 0x0a]));

    const files = lazyPayloadFiles(root);

    expect([...files.keys()]).toContain(PLUGIN_FILE);
    expect(files.getBytes?.(PLUGIN_FILE)?.equals(bytes)).toBe(true);
    expect(files.get(PLUGIN_FILE)).toBe("\uFEFF# probe\r\n");
    expect(() => files.get("SoT/.omp/plugin/rules/binary.md")).toThrow(
      "SoT/.omp/plugin/rules/binary.md is not valid UTF-8",
    );
  });
});

describe("payload tracking check", () => {
  it("passes when the files that the CLI reads are the tracked files", () => {
    expect(payloadTrackingProblems(root, payloadSourcePaths(root))).toEqual([]);
  });

  it("names a file that git does not track", () => {
    write("SoT/.omp/plugin/skills/probe/.DS_Store", "x");
    expect(payloadTrackingProblems(root, [...FIXED_FILES, PLUGIN_FILE])).toEqual([
      "SoT/.omp/plugin/skills/probe/.DS_Store is not tracked, so a checkout deploys it and a release does not: add it with git add, or delete it",
    ]);
  });

  it("names a tracked file that is missing", () => {
    unlinkSync(join(root, ...PLUGIN_FILE.split("/")));
    expect(payloadTrackingProblems(root, [...FIXED_FILES, PLUGIN_FILE])).toEqual([
      `${PLUGIN_FILE} is missing: restore it, or delete it with git rm`,
    ]);
  });

  it("names a tracked file that is a folder on disk", () => {
    unlinkSync(join(root, "SoT", ".omp", "config.yml"));
    mkdirSync(join(root, "SoT", ".omp", "config.yml"));
    expect(payloadTrackingProblems(root, payloadSourcePaths(root))).toEqual([
      "SoT/.omp/config.yml is a folder; the CLI cannot load it: make it a readable UTF-8 file, or delete it",
    ]);
    expect(() => readPayloadFiles(root)).toThrow("SoT/.omp/config.yml is a folder");
  });

  it.each([
    ["a regular file", "isFile", undefined],
    ["a folder", "isDirectory", "is a folder"],
    ["a symbolic link", "isSymbolicLink", "is a symbolic link"],
    ["a FIFO", "isFIFO", "is a FIFO"],
    ["a socket", "isSocket", "is not a regular file"],
  ] as const)("gives the kind problem of %s", (_label, kind, problem) => {
    const is = (name: string) => () => name === kind;
    const stats = {
      isFile: is("isFile"),
      isDirectory: is("isDirectory"),
      isSymbolicLink: is("isSymbolicLink"),
      isFIFO: is("isFIFO"),
    };
    expect(fileKindProblem(stats)).toBe(problem);
  });

  it("names a tracked file that is not valid UTF-8", () => {
    write(PLUGIN_FILE, Buffer.from([0xff]));
    expect(payloadTrackingProblems(root, payloadSourcePaths(root))).toEqual([
      `${PLUGIN_FILE} is not valid UTF-8; the CLI cannot load it: make it a readable UTF-8 file, or delete it`,
    ]);
  });

  it("names a tracked file that the CLI does not read", () => {
    write("SoT/notes.md", "x");
    expect(payloadTrackingProblems(root, [...FIXED_FILES, PLUGIN_FILE, "SoT/notes.md"])).toEqual([
      "SoT/notes.md is tracked but outside the payload: move it under SoT/.omp/plugin/, or delete it with git rm",
    ]);
  });
});

describe.skipIf(process.platform === "win32")(
  "a symbolic link in place of a payload folder",
  () => {
    const PLUGIN_FOLDERS = ["SoT", "SoT/.omp", "SoT/.omp/plugin"] as const;
    const NO_LISTING = "the CLI cannot list the payload files";
    let outside: string;

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), "docks-payload-outside-"));
    });

    afterEach(() => {
      rmSync(outside, { recursive: true, force: true });
    });

    function replaceWithLink(folder: string, target: string): void {
      const place = join(root, ...folder.split("/"));
      rmSync(place, { recursive: true });
      symlinkSync(target, place, "dir");
    }

    function expectRefused(folder: string): void {
      const problem = `${folder} is a symbolic link, not a folder`;
      expect(() => readPayloadFiles(root)).toThrow(problem);
      expect(() => readPayloadFile(root, PLUGIN_FILE)).toThrow(problem);
      expect(payloadTrackingProblems(root, [...FIXED_FILES, PLUGIN_FILE])).toEqual([
        `${problem}; ${NO_LISTING}`,
      ]);
    }

    it.each(PLUGIN_FOLDERS)(
      "refuses %s as a link to a folder that holds the same files",
      (folder) => {
        const target = join(outside, "copy");
        cpSync(join(root, ...folder.split("/")), target, { recursive: true });
        replaceWithLink(folder, target);

        expectRefused(folder);
      },
    );

    it.each(PLUGIN_FOLDERS)(
      "refuses %s as a link with no target, with no read through the link",
      (folder) => {
        replaceWithLink(folder, join(outside, "absent"));

        expectRefused(folder);
      },
    );

    it("refuses a linked folder below the plugin folder, as an entry and as the parent of a tracked file", () => {
      const folder = "SoT/.omp/plugin/skills/probe";
      const target = join(outside, "copy");
      cpSync(join(root, ...folder.split("/")), target, { recursive: true });
      replaceWithLink(folder, target);

      expect(() => readPayloadFiles(root)).toThrow(`${folder} is a symbolic link`);
      expect(() => readPayloadFile(root, PLUGIN_FILE)).toThrow(
        `${folder} is a symbolic link, not a folder`,
      );
      expect(payloadTrackingProblems(root, [...FIXED_FILES, PLUGIN_FILE])).toEqual([
        `${folder} is a symbolic link; the CLI cannot load it: make it a readable UTF-8 file, or delete it`,
        `${folder} is a symbolic link, not a folder; the CLI reads no payload file through it: make it a real folder, or delete it`,
      ]);
    });
  },
);

describe("package version", () => {
  it.each(["", undefined, 1])("refuses %j as the package version", (value) => {
    expect(() => validVersion(value)).toThrow("package.json has no valid version");
  });

  // Spawns `cli/src/main.ts` on purpose. Every other spawning suite runs a
  // prebuilt bundle for speed, so this case is what proves the TypeScript
  // entry - the form the checkout launchers run - still boots and reports.
  it("reports the root package version from the public CLI", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8"));
    const result = spawnSync("bun", [join(REPO_DIR, "cli", "src", "main.ts"), "--version"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("version" in manifest) ||
      !Object.hasOwn(manifest, "version")
    ) {
      throw new Error("package.json has no valid version");
    }
    expect(result.stdout.trim()).toBe(manifest.version);
  });
});
