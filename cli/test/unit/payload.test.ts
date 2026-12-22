import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payloadTrackingProblems } from "../../scripts/payload-check";
import { releaseKitLock, tryAcquireKitLock } from "../../src/engine-native/kitLock";
import { folderSyncLockPath, syncLockPath } from "../../src/engine-native/cachePaths";
import { validVersion } from "../../src/kitVersion";
import { payloadBytes, payloadDisplayPath, payloadText } from "../../src/payload";
import {
  fileKindProblem,
  lazyPayloadFiles,
  payloadSourcePaths,
  readPayloadFile,
  readPayloadFiles,
} from "../../src/payloadSource";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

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

  it("returns defensive Buffer copies from getBytes and payloadBytes in checkout mode", () => {
    const original = Buffer.from("\uFEFF# probe\r\n");
    write(PLUGIN_FILE, original);

    const files = lazyPayloadFiles(root);
    const lazyCopy = files.getBytes?.(PLUGIN_FILE);
    expect(lazyCopy?.equals(original)).toBe(true);
    lazyCopy![0] ^= 0xff;
    expect(files.getBytes?.(PLUGIN_FILE)?.equals(original)).toBe(true);
    expect(files.get(PLUGIN_FILE)).toBe("\uFEFF# probe\r\n");

    const liveFirst = payloadBytes("SoT/toolchain.json");
    const liveOriginal = Buffer.from(liveFirst);
    const liveText = payloadText("SoT/toolchain.json");
    liveFirst[0] ^= 0xff;
    expect(payloadBytes("SoT/toolchain.json").equals(liveOriginal)).toBe(true);
    expect(payloadText("SoT/toolchain.json")).toBe(liveText);
  });

  it.skipIf(process.platform === "win32")(
    "revalidates ancestor folders on preload after an earlier lazy read",
    () => {
      const outside = mkdtempSync(join(tmpdir(), "docks-payload-swap-"));
      try {
        const files = lazyPayloadFiles(root);
        expect(files.get("SoT/.omp/config.yml")).toBe("SoT/.omp/config.yml\n");
        const pluginDir = join(root, "SoT", ".omp", "plugin");
        const moved = join(outside, "plugin");
        cpSync(pluginDir, moved, { recursive: true });
        rmSync(pluginDir, { recursive: true, force: true });
        symlinkSync(moved, pluginDir, "dir");

        expect(() => files.preload?.()).toThrow("SoT/.omp/plugin is a symbolic link, not a folder");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});

describe("pre-sync checkout payload validation", () => {
  function syncCheckoutFixture() {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "docks-payload-sync-")));
    const checkout = join(dir, "checkout");
    const home = join(dir, "home");
    const agentDir = join(home, ".omp", "agent");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    cpSync(join(REPO_DIR, "package.json"), join(checkout, "package.json"));
    cpSync(join(REPO_DIR, "cli", "src"), join(checkout, "cli", "src"), { recursive: true });
    cpSync(join(REPO_DIR, "SoT"), join(checkout, "SoT"), { recursive: true });
    symlinkSync(
      join(REPO_DIR, "node_modules"),
      join(checkout, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    return { dir, checkout, home, agentDir };
  }

  function runCheckoutSync(checkout: string, home: string, args: ReadonlyArray<string>) {
    return spawnSync(
      BUN_RUNTIME,
      ["--no-env-file", join(checkout, "cli", "src", "main.ts"), ...args],
      {
        encoding: "utf8",
        timeout: SPAWN_TIMEOUT_MS,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          DOCKS_KIT_HOME: checkout,
          PI_CODING_AGENT_DIR: "",
          PI_CONFIG_DIR: "",
          OMP_PROFILE: "",
          XDG_CONFIG_HOME: "",
          XDG_DATA_HOME: "",
        },
      },
    );
  }

  it(
    "rejects a non-UTF-8 plugin file during sync --dry-run",
    () => {
      const fixture = syncCheckoutFixture();
      try {
        const badFile = join(fixture.checkout, "SoT", ".omp", "plugin", "rules", "bad-utf8.md");
        writeFileSync(badFile, Buffer.from([0x23, 0x20, 0xff, 0x0a]));

        const result = runCheckoutSync(fixture.checkout, fixture.home, ["sync", "--dry-run"]);

        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain(
          "SoT/.omp/plugin/rules/bad-utf8.md is not valid UTF-8",
        );
      } finally {
        rmSync(fixture.dir, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses real sync before mutating AGENTS.md or config.yml when a plugin file is invalid UTF-8",
    () => {
      const fixture = syncCheckoutFixture();
      try {
        const agents = join(fixture.agentDir, "AGENTS.md");
        const config = join(fixture.agentDir, "config.yml");
        writeFileSync(agents, "sentinel agents\n");
        writeFileSync(config, "sentinel: true\n");
        writeFileSync(
          join(fixture.checkout, "SoT", ".omp", "plugin", "rules", "bad-utf8.md"),
          Buffer.from([0x23, 0x20, 0xff, 0x0a]),
        );

        const result = runCheckoutSync(fixture.checkout, fixture.home, ["sync"]);

        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain(
          "SoT/.omp/plugin/rules/bad-utf8.md is not valid UTF-8",
        );
        expect(readFileSync(agents, "utf8")).toBe("sentinel agents\n");
        expect(readFileSync(config, "utf8")).toBe("sentinel: true\n");
      } finally {
        rmSync(fixture.dir, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "refuses real sync before mutating AGENTS.md or config.yml when a plugin file is a symlink",
    () => {
      const fixture = syncCheckoutFixture();
      try {
        const agents = join(fixture.agentDir, "AGENTS.md");
        const config = join(fixture.agentDir, "config.yml");
        const outside = join(fixture.dir, "outside.md");
        writeFileSync(agents, "sentinel agents\n");
        writeFileSync(config, "sentinel: true\n");
        writeFileSync(outside, "# outside\n");
        symlinkSync(outside, join(fixture.checkout, "SoT", ".omp", "plugin", "rules", "linked.md"));

        const result = runCheckoutSync(fixture.checkout, fixture.home, ["sync"]);

        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain(
          "SoT/.omp/plugin/rules/linked.md is a symbolic link",
        );
        expect(readFileSync(agents, "utf8")).toBe("sentinel agents\n");
        expect(readFileSync(config, "utf8")).toBe("sentinel: true\n");
      } finally {
        rmSync(fixture.dir, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "preloads updated checkout payload bytes after acquiring the sync locks",
    async () => {
      const fixture = syncCheckoutFixture();
      let heldFolderLock = tryAcquireKitLock(folderSyncLockPath(fixture.agentDir), {
        privateDirectory: false,
      });
      let child: ReturnType<typeof spawn> | undefined;
      let childExited = false;
      try {
        expect(heldFolderLock).toBeDefined();
        const checkoutAgents = join(fixture.checkout, "SoT", ".omp", "AGENTS.md");
        writeFileSync(checkoutAgents, "sentinel agents v1\n");

        const binDir = join(fixture.dir, "bin");
        mkdirSync(binDir, { recursive: true });
        if (process.platform === "win32") {
          writeFileSync(join(binDir, "bun.cmd"), `@echo off\r\n"${BUN_RUNTIME}" %*\r\n`);
        } else {
          symlinkSync(BUN_RUNTIME, join(binDir, "bun"));
        }

        child = spawn(
          BUN_RUNTIME,
          ["--no-env-file", join(fixture.checkout, "cli", "src", "main.ts"), "sync"],
          {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              HOME: fixture.home,
              USERPROFILE: fixture.home,
              DOCKS_KIT_HOME: fixture.checkout,
              DOCKS_KIT_SYNC_LOCK_WAIT_MS: "15000",
              PATH: binDir,
              BUN_INSTALL: fixture.home,
              PI_CODING_AGENT_DIR: "",
              PI_CONFIG_DIR: "",
              OMP_PROFILE: "",
              XDG_CONFIG_HOME: "",
              XDG_DATA_HOME: "",
            },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
          child?.once("error", (error) => {
            childExited = true;
            rejectExit(error);
          });
          child?.once("exit", (code) => {
            childExited = true;
            resolveExit(code);
          });
        });

        const homeLockPath = syncLockPath(fixture.home);
        const deadline = Date.now() + SPAWN_TIMEOUT_MS;
        let waitingOnFolderLock = false;
        while (Date.now() < deadline) {
          if (childExited) break;
          if (existsSync(homeLockPath)) {
            const probe = tryAcquireKitLock(homeLockPath, { privateDirectory: false });
            if (probe === undefined) {
              waitingOnFolderLock = true;
              break;
            }
            releaseKitLock(probe);
          }
          await delay(25);
        }
        expect(waitingOnFolderLock, `${stdout}\n${stderr}`).toBe(true);

        writeFileSync(checkoutAgents, "sentinel agents v2\n");
        if (heldFolderLock !== undefined) {
          releaseKitLock(heldFolderLock);
          heldFolderLock = undefined;
        }

        const status = await exitPromise;
        expect(status, `${stdout}\n${stderr}`).toBe(0);
        expect(readFileSync(join(fixture.agentDir, "AGENTS.md"), "utf8")).toBe(
          "sentinel agents v2\n",
        );
      } finally {
        if (heldFolderLock !== undefined) releaseKitLock(heldFolderLock);
        if (child !== undefined && !childExited) {
          child.kill("SIGKILL");
          await new Promise<void>((resolveDone) => {
            child?.once("exit", () => resolveDone());
          });
        }
        rmSync(fixture.dir, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );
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
