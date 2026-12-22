import { BunServices } from "@effect/platform-bun";
import { spawnSync } from "node:child_process";
import { Effect, Exit, FileSystem, Layer, Result } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  linkSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { parse } from "yaml";

import { rootCommand } from "../../src/commands/root";
import { syncLockPath } from "../../src/engine-native/cachePaths";
import { errorMessage } from "../../src/engine-native/errorText";
import { releaseKitLock, tryAcquireKitLock, type KitLock } from "../../src/engine-native/kitLock";
import {
  FAST_ON_TIER,
  requireDeployedConfig,
  toggleDeployedOpenAiTier,
  toggleOpenAiTier,
  type OpenAiOnTier,
} from "../../src/engine-native/ompFastMode";
import { mergeOmpConfig } from "../../src/engine-native/ompYaml";
import { OmpYamlReader, YamlReadFailure } from "../../src/engine-native/ompYamlReader";
import { payloadText } from "../../src/payload";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { isolatedHomeEnv } from "../lib/goldenResources";
import { OMP_PATH_ENV_KEYS } from "../../src/engine-native/ompPaths";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const roots: Array<string> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * The reader layer of a test. Vitest runs on Node.js, where `Bun` is absent,
 * so the in-process tests read with YAML 2.9.1 `parse` instead of omp's Bun
 * reader, or with a stub reader; the spawned tests run the real Bun reader.
 */
const readerLayer = (read: (text: string) => unknown = parse) =>
  Layer.succeed(
    OmpYamlReader,
    OmpYamlReader.of({
      read: (text) =>
        Effect.try({
          try: () => read(text),
          catch: (cause) => new YamlReadFailure({ message: errorMessage(cause) }),
        }),
    }),
  );

/** The file system calls that a hook can watch: each gets the call count and the path. */
interface FsHooks {
  readonly realPath?: (call: number, path: string) => void;
  readonly lstat?: (call: number, path: string) => void;
  readonly stat?: (call: number, path: string) => void;
  readonly readFile?: (call: number, path: string) => void;
}

/**
 * The Bun file system, with each hook run right before the call that it
 * names, so a test can stand in for another writer at an exact step of the
 * toggle. The count starts at 1 for each call name.
 */
const hookedFileSystem = (hooks: FsHooks) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const counts = { realPath: 0, lstat: 0, stat: 0, readFile: 0 };
      return {
        ...fs,
        realPath: (path: string) =>
          Effect.suspend(() => {
            hooks.realPath?.((counts.realPath += 1), path);
            return fs.realPath(path);
          }),
        lstat: (path: string) =>
          Effect.suspend(() => {
            hooks.lstat?.((counts.lstat += 1), path);
            return fs.lstat(path);
          }),
        stat: (path: string) =>
          Effect.suspend(() => {
            hooks.stat?.((counts.stat += 1), path);
            return fs.stat(path);
          }),
        readFile: (path: string) =>
          Effect.suspend(() => {
            hooks.readFile?.((counts.readFile += 1), path);
            return fs.readFile(path);
          }),
      };
    }),
  ).pipe(Layer.provide(BunServices.layer));

/**
 * The outcome of a deployed toggle of `configPath` to `priority` through
 * `hooks`: its error, or its result when it succeeds, so that an assertion on
 * the error fails on its value.
 */
const deployedOutcome = (configPath: string, hooks: FsHooks) =>
  Effect.runPromise(
    toggleDeployedOpenAiTier(configPath, "priority").pipe(
      Effect.match({
        onFailure: (error): unknown => error,
        onSuccess: (toggle): unknown => toggle,
      }),
      Effect.provide(Layer.mergeAll(hookedFileSystem(hooks), readerLayer())),
    ),
  );

const CONFIG = `# user note
tier:
  openai: none
  anthropic: none

advisor:
  enabled: true
`;

/** Run the pure toggle with `read` as omp's reader. */
const runToggle = (text: string, onTier: OpenAiOnTier, read?: (text: string) => unknown) =>
  toggleOpenAiTier(text, onTier).pipe(Effect.provide(readerLayer(read)));

/** The toggle of `docks-kit --fast`, read with YAML 2.9.1. */
const toggleFast = (text: string) => Effect.runSync(runToggle(text, FAST_ON_TIER));

/** The refusal reason of a toggle that must refuse. */
const refusalOf = (text: string, read?: (text: string) => unknown) =>
  Effect.runSync(Effect.flip(runToggle(text, FAST_ON_TIER, read))).reason;

/** The refusal of a rewrite that would change another setting as omp reads it. */
const REWRITE_REFUSAL = (next: string) =>
  `omp config.yml cannot be rewritten without changing other settings that omp reads (a YAML anchor, alias, or tag that the parsers read differently); first replace each alias of an anchor on tier with its value, then set tier.openai to ${next} by hand`;

/** The refusal of a legacy `serviceTier` that sets the effective OpenAI tier. */
const LEGACY_REFUSAL =
  "omp config.yml sets the OpenAI tier through the legacy key 'serviceTier'; replace it with the tier values that omp derives from it (for each provider it sets), replace each alias of serviceTier with its value, then retry";

describe("toggleOpenAiTier with priority (--fast)", () => {
  it("turns fast on and changes only tier.openai", () => {
    const toggle = toggleFast(CONFIG);
    expect(toggle).toMatchObject({ previous: "none", next: "priority" });
    expect(toggle.text).toBe(CONFIG.replace("openai: none", "openai: priority"));
  });

  it("turns fast off when tier.openai is priority", () => {
    const toggle = toggleFast(toggleFast(CONFIG).text);
    expect(toggle).toMatchObject({ previous: "priority", next: "none" });
    expect(toggle.text).toBe(CONFIG);
  });

  it("replaces ultrafast with plain fast instead of turning off", () => {
    const toggle = toggleFast(CONFIG.replace("openai: none", "openai: ultrafast"));
    expect(toggle).toMatchObject({ previous: "ultrafast", next: "priority" });
  });

  it("treats a missing tier block as off and creates it", () => {
    const toggle = toggleFast("advisor:\n  enabled: true\n");
    expect(toggle).toMatchObject({ previous: "none", next: "priority" });
    expect(parse(toggle.text)).toEqual({
      advisor: { enabled: true },
      tier: { openai: "priority" },
    });
  });

  it("rejects a tier key that is not a mapping", () => {
    expect(refusalOf("tier: fast\n")).toMatchObject({
      _tag: "TierNotMapping",
      message: "omp config.yml key 'tier' must be a mapping",
    });
  });

  it.each([
    ["an empty tier", "tier: # set by hand\n"],
    ["tier: null", "tier: null # set by hand\n"],
    ["tier: ~", "tier: ~ # set by hand\n"],
    ["tier: !!null", "tier: !!null # set by hand\n"],
  ])(
    "treats %s as off, turns fast on, then off again, and keeps the rest and its comment",
    (_name, tier) => {
      const text = `# user note\n${tier}advisor:\n  enabled: true\n`;
      const on = toggleFast(text);
      expect(on).toMatchObject({ previous: "none", next: "priority" });
      expect(on.text.startsWith("# user note\n")).toBe(true);
      expect(on.text).toContain("# set by hand");
      expect(parse(on.text)).toEqual({ tier: { openai: "priority" }, advisor: { enabled: true } });

      const off = toggleFast(on.text);
      expect(off).toMatchObject({ previous: "priority", next: "none" });
      expect(off.text).toContain("# set by hand");
      expect(parse(off.text)).toEqual({ tier: { openai: "none" }, advisor: { enabled: true } });
    },
  );

  it("refuses a rewrite when omp's reading of it changes another setting", () => {
    // A reader that reads the rewritten text with one more setting, as when
    // omp's parser reads a tag or an alias differently from the writer.
    const text = "advisor:\n  enabled: true\n";
    const reader = (yaml: string) => (yaml === text ? parse(yaml) : { ...parse(yaml), x: 1 });
    expect(refusalOf(text, reader)._tag).toBe("RewriteChangesSettings");
  });

  it("refuses a rewrite that the writer cannot serialize", () => {
    // Replacing the anchored null leaves its alias without an anchor.
    expect(refusalOf("tier: &unset null\nautoResume: *unset\n")).toMatchObject({
      _tag: "RewriteChangesSettings",
      message: REWRITE_REFUSAL("priority"),
    });
  });

  it("compares infinity exactly, so a rewrite that reads .inf where null was is refused", () => {
    const text = "tier: null\nwarn: null\n";
    const reader = (yaml: string) =>
      yaml === text ? parse(yaml) : { ...parse(yaml), warn: Number.POSITIVE_INFINITY };
    expect(refusalOf(text, reader)._tag).toBe("RewriteChangesSettings");
  });

  it("compares mapping keys in order, so a rewrite that reorders keys is refused", () => {
    // omp reads some maps, such as retry fallback chains, by their key order.
    const text = "tier: null\nchains:\n  a: [x]\n  b: [y]\n";
    const reader = (yaml: string) => {
      const value = parse(yaml);
      return yaml === text ? value : { ...value, chains: { b: ["y"], a: ["x"] } };
    };
    expect(refusalOf(text, reader)._tag).toBe("RewriteChangesSettings");
  });

  it("compares object sharing, so a rewrite that splits a shared object is refused", () => {
    // An alias shares one object between two settings, and omp's settings
    // migration can change that object in place.
    const text = "tier: null\ngrep: &s {}\nglob: *s\n";
    const reader = (yaml: string) =>
      yaml === text ? parse(yaml) : { ...parse(yaml), grep: {}, glob: {} };
    expect(refusalOf(text, reader)._tag).toBe("RewriteChangesSettings");
    expect(toggleFast(text).text).toContain("glob: *s");
  });

  it("toggles beside a cyclic alias and keeps it", () => {
    const toggle = toggleFast("tier: null\nmetadata: &m\n  self: *m\n");
    expect(toggle).toMatchObject({ previous: "none", next: "priority" });
    expect(toggle.text).toContain("self: *m");
  });

  it.each([
    ["priority", "tier: null\n"],
    ["openai-only", ""],
    ["flex", "tier:\n  anthropic: priority\n"],
  ])("refuses serviceTier: %s while tier has no openai key", (legacy, tier) => {
    expect(refusalOf(`serviceTier: ${legacy}\n${tier}`)).toMatchObject({
      _tag: "LegacyServiceTier",
      message: LEGACY_REFUSAL,
    });
  });

  it.each([
    ["an ignored serviceTier value beside tier: null", "serviceTier: none\ntier: null\n", "none"],
    [
      "a serviceTier that sets only another provider",
      "serviceTier: claude-only\ntier: null\n",
      "claude-only",
    ],
    [
      "a serviceTier beside an explicit tier.openai",
      "serviceTier: priority\ntier:\n  openai: none\n",
      "priority",
    ],
  ])("toggles %s and keeps serviceTier", (_name, text, legacy) => {
    const toggle = toggleFast(text);
    expect(toggle).toMatchObject({ previous: "none", next: "priority" });
    expect(parse(toggle.text)).toEqual({ serviceTier: legacy, tier: { openai: "priority" } });
  });

  it.each([
    ["a number", "tier: 5\n"],
    ["a quoted 'null' string", "tier: 'null'\n"],
    ["a sequence", "tier:\n  - openai\n"],
  ])("still rejects %s as tier", (_name, text) => {
    expect(refusalOf(text)._tag).toBe("TierNotMapping");
  });

  it("refuses YAML that the kit's parser rejects with InvalidConfigYaml", () => {
    const reason = refusalOf("tier: [\n");
    expect(reason._tag).toBe("InvalidConfigYaml");
    expect(reason.message.startsWith("Invalid omp config.yml YAML: ")).toBe(true);
  });

  it("refuses YAML that omp's reader rejects with InvalidConfigYaml", () => {
    const reader = () => {
      throw new Error("Unresolved alias");
    };
    expect(refusalOf("tier: null\n", reader)).toMatchObject({
      _tag: "InvalidConfigYaml",
      message: "Invalid omp config.yml YAML: Unresolved alias",
    });
  });

  it("refuses a rewrite that omp's reader rejects with RewriteChangesSettings", () => {
    const text = "tier: null\n";
    const reader = (yaml: string) => {
      if (yaml === text) return parse(yaml);
      throw new Error("Unresolved alias");
    };
    expect(refusalOf(text, reader)._tag).toBe("RewriteChangesSettings");
  });

  it("refuses a root that is not a mapping with ConfigRootNotMapping", () => {
    expect(refusalOf("- openai\n")).toMatchObject({
      _tag: "ConfigRootNotMapping",
      message: "omp config.yml root must be a mapping",
    });
  });

  it("survives a sync merge with the shipped SoT config", () => {
    const deployed = toggleFast(CONFIG).text;
    const merged = parse(
      Result.getOrThrow(mergeOmpConfig(payloadText("SoT/.omp/config.yml"), deployed)),
    );
    expect(merged.tier.openai).toBe("priority");
  });
});

describe("toggleOpenAiTier with ultrafast", () => {
  const toggleUltra = (text: string) => Effect.runSync(runToggle(text, "ultrafast"));

  it("turns ultrafast on from none and changes only tier.openai", () => {
    const toggle = toggleUltra(CONFIG);
    expect(toggle).toMatchObject({ previous: "none", next: "ultrafast" });
    expect(toggle.text).toBe(CONFIG.replace("openai: none", "openai: ultrafast"));
  });

  it("turns ultrafast off when tier.openai is ultrafast", () => {
    const toggle = toggleUltra(toggleUltra(CONFIG).text);
    expect(toggle).toMatchObject({ previous: "ultrafast", next: "none" });
    expect(toggle.text).toBe(CONFIG);
  });

  it("replaces priority with ultrafast instead of turning off", () => {
    const toggle = toggleUltra(CONFIG.replace("openai: none", "openai: priority"));
    expect(toggle).toMatchObject({ previous: "priority", next: "ultrafast" });
    expect(toggle.text).toBe(CONFIG.replace("openai: none", "openai: ultrafast"));
  });

  it("treats an unset tier.openai as off and keeps tier.anthropic", () => {
    const toggle = toggleUltra("tier:\n  anthropic: priority\n");
    expect(toggle).toMatchObject({ previous: "none", next: "ultrafast" });
    expect(parse(toggle.text)).toEqual({ tier: { anthropic: "priority", openai: "ultrafast" } });
  });

  it("lets --fast replace ultrafast with priority", () => {
    const toggle = toggleFast(toggleUltra(CONFIG).text);
    expect(toggle).toMatchObject({ previous: "ultrafast", next: "priority" });
    expect(toggle.text).toBe(CONFIG.replace("openai: none", "openai: priority"));
  });
});

describe("toggleDeployedOpenAiTier", () => {
  it("keeps a symlinked config.yml a link", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-fast-link-"));
    roots.push(root);
    const dotfiles = join(root, "dotfiles");
    mkdirSync(dotfiles);
    const linkTarget = join(dotfiles, "config.yml");
    writeFileSync(linkTarget, CONFIG);
    const configPath = join(root, "config.yml");
    symlinkSync(linkTarget, configPath);

    const toggle = await Effect.runPromise(
      toggleDeployedOpenAiTier(configPath, "priority").pipe(
        Effect.provide(Layer.mergeAll(BunServices.layer, readerLayer())),
      ),
    );

    expect(toggle).toMatchObject({ previous: "none", next: "priority" });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(parse(readFileSync(linkTarget, "utf8")).tier.openai).toBe("priority");
  });

  it.each([
    [
      "another setting of the same length",
      (text: string) => text.replace("anthropic: none", "anthropic: nono"),
    ],
    ["a UTF-8 byte order mark", (text: string) => `\uFEFF${text}`],
  ])(
    "refuses with ConfigChanged when another writer adds %s during the check",
    async (_name, edit) => {
      const root = mkdtempSync(join(tmpdir(), "omp-fast-changed-"));
      roots.push(root);
      const configPath = join(root, "config.yml");
      // A whole second, so the time that the guard reads and the time that
      // the save restores are the same on every file system.
      const time = new Date("2026-01-01T00:00:00Z");
      writeFileSync(configPath, CONFIG);
      utimesSync(configPath, time, time);
      const changed = edit(CONFIG);
      // The reader stands in for omp, which saves while the toggle reads. The
      // save keeps the inode and the modification time, so only the bytes
      // tell the change.
      const read = (text: string) => {
        if (text === CONFIG) {
          writeFileSync(configPath, changed);
          utimesSync(configPath, time, time);
        }
        return parse(text);
      };

      const error = await Effect.runPromise(
        Effect.flip(
          toggleDeployedOpenAiTier(configPath, "priority").pipe(
            Effect.provide(Layer.mergeAll(BunServices.layer, readerLayer(read))),
          ),
        ),
      );

      expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigChanged" } });
      expect(readFileSync(configPath, "utf8")).toBe(changed);
    },
  );

  /** A temporary folder for one deployed-config case, removed after the test. */
  const caseRoot = (prefix: string) => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  };

  /** A config.yml link to `old.yml` that holds `oldText`, beside `new.yml`. */
  const linkedConfig = (oldText: string) => {
    const root = caseRoot("omp-fast-retarget-");
    const oldTarget = join(root, "old.yml");
    const newTarget = join(root, "new.yml");
    const other = CONFIG.replace("anthropic: none", "anthropic: priority");
    writeFileSync(oldTarget, oldText);
    writeFileSync(newTarget, other);
    const configPath = join(root, "config.yml");
    symlinkSync(oldTarget, configPath);
    const retarget = () => {
      rmSync(configPath);
      symlinkSync(newTarget, configPath);
    };
    return { configPath, oldTarget, newTarget, other, retarget };
  };

  // Each check runs realPath, lstat of the target, then stat through
  // config.yml; the third check runs after the second read.
  it.each([
    ["before the lstat of the last check", "lstat" as const],
    ["after the lstat and before the stat of the last check", "stat" as const],
  ])("refuses with ConfigChanged when config.yml moves to another file %s", async (_name, step) => {
    const link = linkedConfig(CONFIG);
    const error = await deployedOutcome(link.configPath, {
      [step]: (call: number) => {
        if (call === 3) link.retarget();
      },
    });

    expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigChanged" } });
    expect(readFileSync(link.oldTarget, "utf8")).toBe(CONFIG);
    expect(readFileSync(link.newTarget, "utf8")).toBe(link.other);
    expect(readlinkSync(link.configPath)).toBe(link.newTarget);
  });

  it("refuses with ConfigChanged when config.yml moves to a hard link of the same file before the lstat of the last check", async () => {
    const root = caseRoot("omp-fast-hardlink-");
    const oldTarget = join(root, "old.yml");
    const newTarget = join(root, "new.yml");
    writeFileSync(oldTarget, CONFIG);
    // The same file under a second name: its identity, time, and bytes match,
    // so only the path tells the move.
    linkSync(oldTarget, newTarget);
    const configPath = join(root, "config.yml");
    symlinkSync(oldTarget, configPath);
    const error = await deployedOutcome(configPath, {
      lstat: (call) => {
        if (call !== 3) return;
        rmSync(configPath);
        symlinkSync(newTarget, configPath);
      },
    });

    expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigChanged" } });
    expect(readFileSync(newTarget, "utf8")).toBe(CONFIG);
    expect(readFileSync(oldTarget, "utf8")).toBe(CONFIG);
  });

  it("refuses with ConfigChanged, before it parses, when config.yml moves during the first check", async () => {
    // The old target is not YAML, so a toggle that parsed it would refuse
    // with InvalidConfigYaml instead.
    const link = linkedConfig("tier: [\n");
    const error = await deployedOutcome(link.configPath, {
      stat: (call) => {
        if (call === 1) link.retarget();
      },
    });

    expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigChanged" } });
    expect(readFileSync(link.newTarget, "utf8")).toBe(link.other);
  });

  it("refuses with ConfigChanged when another writer saves config.yml as a new file after the lstat of the last check", async () => {
    const root = caseRoot("omp-fast-replace-");
    const configPath = join(root, "config.yml");
    writeFileSync(configPath, CONFIG);
    const saved = CONFIG.replace("anthropic: none", "anthropic: priority");
    // An editor saves through a temporary file and a rename, so config.yml
    // is a new file at the same path.
    const error = await deployedOutcome(configPath, {
      stat: (call) => {
        if (call !== 3) return;
        writeFileSync(join(root, "config.yml.tmp"), saved);
        renameSync(join(root, "config.yml.tmp"), configPath);
      },
    });

    expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigChanged" } });
    expect(readFileSync(configPath, "utf8")).toBe(saved);
  });

  /** A config.yml in `agent/`, and a step that replaces `agent/` with a file. */
  const nestedConfig = () => {
    const root = caseRoot("omp-fast-notdir-");
    const folder = join(root, "agent");
    mkdirSync(folder);
    const configPath = join(folder, "config.yml");
    writeFileSync(configPath, CONFIG);
    const moved = join(root, "agent.moved", "config.yml");
    const replaceFolder = () => {
      renameSync(folder, join(root, "agent.moved"));
      writeFileSync(folder, "a file now\n");
    };
    return { configPath, moved, replaceFolder };
  };

  // Each check runs realPath, lstat, stat, and realPath again, so the second
  // check runs realPath calls 3 and 4, lstat call 2, and stat call 2.
  it.each([
    ["before the first realPath of the second check", "realPath" as const, 3, "ConfigMissing"],
    ["before the lstat of the second check", "lstat" as const, 2, "ConfigChanged"],
    ["before the stat of the second check", "stat" as const, 2, "ConfigChanged"],
    ["before the last realPath of the second check", "realPath" as const, 4, "ConfigChanged"],
  ])("refuses when a folder of the path becomes a file %s", async (_name, step, at, reason) => {
    const nested = nestedConfig();
    const error = await deployedOutcome(nested.configPath, {
      [step]: (call: number) => {
        if (call === at) nested.replaceFolder();
      },
    });

    expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: reason } });
    expect(readFileSync(nested.moved, "utf8")).toBe(CONFIG);
  });

  it("refuses with ConfigMissing when a folder of the path is a file from the start", async () => {
    const root = caseRoot("omp-fast-notdir-start-");
    writeFileSync(join(root, "agent"), "a file\n");
    const configPath = join(root, "agent", "config.yml");

    const fromCheck = await Effect.runPromise(
      Effect.flip(requireDeployedConfig(configPath).pipe(Effect.provide(BunServices.layer))),
    );
    const fromToggle = await deployedOutcome(configPath, {});

    for (const error of [fromCheck, fromToggle]) {
      expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigMissing" } });
    }
  });

  it("refuses with ConfigChanged when config.yml becomes a folder at the second read", async () => {
    const root = caseRoot("omp-fast-folder-");
    const configPath = join(root, "config.yml");
    writeFileSync(configPath, CONFIG);
    // The second read fails on the folder; the check after it turns that
    // failure into a change.
    const error = await deployedOutcome(configPath, {
      readFile: (call) => {
        if (call !== 2) return;
        renameSync(configPath, join(root, "config.moved"));
        mkdirSync(configPath);
      },
    });

    expect(error).toMatchObject({ _tag: "TierToggleError", reason: { _tag: "ConfigChanged" } });
    expect(readFileSync(join(root, "config.moved"), "utf8")).toBe(CONFIG);
  });
});

/** The lock file that a writing sync takes inside the omp agent folder. */
const FOLDER_LOCK = ".docks-kit-sync-lock.db";

/**
 * Run the `docks-kit` root command with `argv` in this process. Record what
 * it prints and its exit code: the code of a `process.exit` call, else 1 for
 * a failure and 0 for a success, as `BunRuntime.runMain` does.
 */
async function runRoot(
  argv: ReadonlyArray<string>,
  read?: (text: string) => unknown,
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const lines: Array<string> = [];
  const record = (...values: Array<unknown>) => void lines.push(values.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => record(chunk) ?? true);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => record(chunk) ?? true);
  const exitCodes: Array<number> = [];
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exitCodes.push(Number(code ?? 0));
    throw new Error(`exit ${String(code)}`);
  });

  const exit = await Effect.runPromiseExit(
    Command.runWith(rootCommand, { version: "x" })(argv).pipe(
      Effect.provide(Layer.mergeAll(BunServices.layer, readerLayer(read))),
    ),
  );
  vi.restoreAllMocks();

  const exitCode = exitCodes[0] ?? (Exit.isSuccess(exit) ? 0 : 1);
  return { exitCode, output: lines.join("\n") };
}

/** A temporary HOME for `--fast` and `--ultrafast`, set in-process, with the lock wait bound `waitMs`. */
function fastHome(waitMs: string): { readonly home: string; readonly agentDir: string } {
  const created = mkdtempSync(join(tmpdir(), "omp-fast-lock-"));
  roots.push(created);
  const home = realpathSync.native(created);
  // engineHome reads USERPROFILE on win32, so both keys point at the temp home.
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const key of OMP_PATH_ENV_KEYS) vi.stubEnv(key, undefined);
  vi.stubEnv("DOCKS_KIT_SYNC_LOCK_WAIT_MS", waitMs);
  return { home, agentDir: join(home, ".omp", "agent") };
}

/** Take the lock at `path` as another run does, or throw when it is held. */
function takeLock(path: string, privateDirectory: boolean): KitLock {
  const held = tryAcquireKitLock(path, { privateDirectory });
  if (held === undefined) throw new Error(`expected a free lock at ${path}`);
  return held;
}

function heldLine(lock: string): string {
  return `another docks-kit sync holds ${lock}; run sync again after it ends`;
}

describe("--fast under the folder lock", () => {
  it("exits 1 with the held line and leaves config.yml unchanged while a sync holds the omp agent folder", async () => {
    // A short wait, so that the held lock ends the run quickly.
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);
    const lock = join(agentDir, FOLDER_LOCK);
    const held = takeLock(lock, false);

    try {
      const run = await runRoot(["--fast"]);

      expect(run.exitCode).toBe(1);
      expect(run.output).toContain(heldLine(lock));
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    } finally {
      releaseKitLock(held);
    }
  });

  it("exits 1 with the held line and leaves config.yml unchanged while a sync holds the home sync lock", async () => {
    const { home, agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);
    const lock = syncLockPath(home);
    const held = takeLock(lock, true);

    try {
      const run = await runRoot(["--fast"]);

      expect(run.exitCode).toBe(1);
      expect(run.output).toContain(heldLine(lock));
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    } finally {
      releaseKitLock(held);
    }
  });

  it("exits 2 before any lock when config.yml is missing, so a folder that appears during the home lock wait is not toggled", async () => {
    // A long wait: a run that waits for the home lock is still waiting when the folder appears.
    const { home, agentDir } = fastHome("10000");
    const configPath = join(agentDir, "config.yml");
    const homeLock = takeLock(syncLockPath(home), true);
    let folderLock: KitLock | undefined;

    try {
      const pending = runRoot(["--fast"]);
      // The check before the locks ends the run at once; a run that waits is still pending.
      await Promise.race([pending, sleepMs(3000)]);
      expect(existsSync(join(home, ".omp"))).toBe(false);

      // A sync of another home that shares the folder creates it and holds its lock.
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(configPath, CONFIG);
      folderLock = takeLock(join(agentDir, FOLDER_LOCK), false);
      releaseKitLock(homeLock);
      const run = await pending;

      expect(run.exitCode).toBe(2);
      // The kit joins its paths with "/", so compare the path without its separator style.
      expect(run.output.replaceAll("\\", "/")).toContain(
        `${configPath.replaceAll("\\", "/")} does not exist; run 'docks-kit sync' first`,
      );
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    } finally {
      if (folderLock !== undefined) releaseKitLock(folderLock);
      else releaseKitLock(homeLock);
    }
  });

  it("exits 1 with the held line when another home takes the omp agent folder lock while --fast waits for the home lock", async () => {
    // The home lock goes before this wait ends; the folder lock stays past it.
    const { home, agentDir } = fastHome("1000");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);
    const homeLock = takeLock(syncLockPath(home), true);
    const lock = join(agentDir, FOLDER_LOCK);
    let folderLock: KitLock | undefined;

    try {
      const pending = runRoot(["--fast"]);
      await sleepMs(200);
      folderLock = takeLock(lock, false);
      releaseKitLock(homeLock);
      const run = await pending;

      expect(run.exitCode).toBe(1);
      expect(run.output).toContain(heldLine(lock));
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    } finally {
      if (folderLock !== undefined) releaseKitLock(folderLock);
      else releaseKitLock(homeLock);
    }
  });
});

describe("--ultrafast", () => {
  it("toggles tier.openai to ultrafast and back to none, and keeps tier.anthropic", async () => {
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG.replace("anthropic: none", "anthropic: priority"));
    const shownPath = configPath.replaceAll("\\", "/");

    const on = await runRoot(["--ultrafast"]);
    expect(on.exitCode).toBe(0);
    expect(on.output.replaceAll("\\", "/")).toContain(
      `omp ultrafast mode ON for OpenAI/Codex models: tier.openai none -> ultrafast in ${shownPath}`,
    );
    expect(on.output).toContain(
      "New omp sessions use it; in a running session, use /fast ultra|off or restart omp.",
    );
    expect(parse(readFileSync(configPath, "utf8")).tier).toEqual({
      openai: "ultrafast",
      anthropic: "priority",
    });

    const off = await runRoot(["--ultrafast"]);
    expect(off.exitCode).toBe(0);
    expect(off.output.replaceAll("\\", "/")).toContain(
      `omp ultrafast mode OFF for OpenAI/Codex models: tier.openai ultrafast -> none in ${shownPath}`,
    );
    expect(parse(readFileSync(configPath, "utf8")).tier).toEqual({
      openai: "none",
      anthropic: "priority",
    });
  });
});

describe("--fast refusals", () => {
  it.each([
    ["a number tier", "tier: 5\n", "omp config.yml key 'tier' must be a mapping"],
    ["a quoted 'null' tier", "tier: 'null'\n", "omp config.yml key 'tier' must be a mapping"],
    ["a sequence tier", "tier:\n  - openai\n", "omp config.yml key 'tier' must be a mapping"],
  ])("exits 2 for %s and leaves config.yml unchanged", async (_name, text, message) => {
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, text);

    const run = await runRoot(["--fast"]);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain(message);
    expect(readFileSync(configPath, "utf8")).toBe(text);
  });
});

describe("--fast failures at the CLI boundary", () => {
  it("exits 2 with the wait-bound diagnostic for an invalid DOCKS_KIT_SYNC_LOCK_WAIT_MS and creates no lock", async () => {
    const { home, agentDir } = fastHome("-1");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);

    const run = await runRoot(["--fast"]);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain("DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer");
    expect(existsSync(syncLockPath(home))).toBe(false);
    expect(existsSync(join(agentDir, FOLDER_LOCK))).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
  });

  it("exits 1 and names the lock when a folder takes the place of the home lock file", async () => {
    const { home, agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);
    mkdirSync(syncLockPath(home), { recursive: true });

    const run = await runRoot(["--fast"]);

    expect(run.exitCode).toBe(1);
    // SQLite's cause follows the path.
    expect(run.output).toContain(
      `cannot take the lock ${syncLockPath(home)}: unable to open database file`,
    );
    expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
  });

  it("exits 1 with the read error when config.yml is a folder", async () => {
    const { agentDir } = fastHome("100");
    const configPath = join(agentDir, "config.yml");
    mkdirSync(configPath, { recursive: true });

    const run = await runRoot(["--fast"]);

    expect(run.exitCode).toBe(1);
    expect(run.output.replaceAll("\\", "/")).toContain(configPath.replaceAll("\\", "/"));
    // The native cause names the error; its text is stable on Linux.
    if (process.platform === "linux") expect(run.output).toContain("EISDIR");
  });

  it("exits 2 and leaves config.yml unchanged when another writer changes it during the check", async () => {
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);
    const changed = CONFIG.replace("enabled: true", "enabled: false");
    // The reader stands in for omp, which saves another setting while the
    // toggle reads the file.
    const read = (text: string) => {
      if (text === CONFIG) writeFileSync(configPath, changed);
      return parse(text);
    };

    const run = await runRoot(["--fast"], read);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain("changed while the toggle checked it; run the toggle again");
    expect(readFileSync(configPath, "utf8")).toBe(changed);
  });

  it("exits 2 with ConfigMissing when config.yml goes away during the check", async () => {
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    const configPath = join(agentDir, "config.yml");
    writeFileSync(configPath, CONFIG);
    const read = (text: string) => {
      if (text === CONFIG && existsSync(configPath)) renameSync(configPath, `${configPath}.moved`);
      return parse(text);
    };

    const run = await runRoot(["--fast"], read);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain("does not exist; run 'docks-kit sync' first");
    expect(existsSync(configPath)).toBe(false);
  });

  it("shows terminal controls from invalid YAML as escapes", async () => {
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "config.yml"), "tier: [\u001b[2J\n");

    const run = await runRoot(["--fast"]);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain("Invalid omp config.yml YAML: ");
    expect(run.output).not.toContain("\u001b");
    expect(run.output).toContain("\\u001b");
  });

  it("shows a previous tier that omp does not document as another value", async () => {
    const { agentDir } = fastHome("100");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "config.yml"), 'tier:\n  openai: "\\e[2Jx"\n');

    const run = await runRoot(["--fast"]);

    expect(run.exitCode).toBe(0);
    expect(run.output).toContain("tier.openai another value -> priority");
    expect(run.output).not.toContain("\u001b");
  });

  it("refuses a missing config.yml with the ConfigMissing reason", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-fast-missing-"));
    roots.push(root);
    const path = join(realpathSync.native(root), "x.yml");

    const error = await Effect.runPromise(
      Effect.flip(requireDeployedConfig(path).pipe(Effect.provide(BunServices.layer))),
    );

    expect(error.reason).toMatchObject({
      _tag: "ConfigMissing",
      message: `${path} does not exist; run 'docks-kit sync' first`,
    });
  });
});

describe("--fast write failures", () => {
  // Root ignores the folder mode, and Windows ignores a read-only folder.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "exits 1 with the write error and leaves config.yml unchanged when the atomic replacement fails",
    async () => {
      const { home, agentDir } = fastHome("100");
      mkdirSync(agentDir, { recursive: true });
      // The agent folder and both lock folders stay writable; the link target's
      // folder does not, so replaceFile fails at its temporary file.
      const target = join(home, "dotfiles");
      mkdirSync(target);
      const linkTarget = join(target, "config.yml");
      writeFileSync(linkTarget, CONFIG);
      symlinkSync(linkTarget, join(agentDir, "config.yml"));
      chmodSync(target, 0o500);

      try {
        const run = await runRoot(["--fast"]);

        expect(run.exitCode).toBe(1);
        expect(run.output).toContain("EACCES");
        expect(readFileSync(linkTarget, "utf8")).toBe(CONFIG);
        const deployed = join(agentDir, "config.yml");
        expect(lstatSync(deployed).isSymbolicLink()).toBe(true);
        expect(readlinkSync(deployed)).toBe(linkTarget);
        expect(readFileSync(deployed, "utf8")).toBe(CONFIG);
      } finally {
        chmodSync(target, 0o700);
      }
    },
  );
});

interface DeployedHome {
  readonly home: string;
  readonly configPath: string;
}

function deployedHome(config: string): DeployedHome {
  const created = mkdtempSync(join(tmpdir(), "omp-fast-spawn-"));
  roots.push(created);
  const home = realpathSync.native(created);
  const agentDir = join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  const configPath = join(agentDir, "config.yml");
  writeFileSync(configPath, config);
  return { home, configPath };
}

/** Run the bundled `docks-kit <flag>` with the real Bun reader in a home from `deployedHome`. */
function spawnToggle(
  { home, configPath }: DeployedHome,
  flag: "--fast" | "--ultrafast",
): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly after: string;
} {
  const run = spawnSync(BUN_RUNTIME, [cliEntry(), flag], {
    encoding: "utf8",
    env: isolatedHomeEnv(home, { DOCKS_KIT_SYNC_LOCK_WAIT_MS: "100" }),
    timeout: SPAWN_TIMEOUT_MS,
  });
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    after: readFileSync(configPath, "utf8"),
  };
}

const spawnFast = (config: string) => spawnToggle(deployedHome(config), "--fast");

describe("spawned docks-kit --ultrafast", () => {
  it(
    "turns ultrafast on and off and keeps the other keys",
    () => {
      const home = deployedHome(CONFIG);

      const on = spawnToggle(home, "--ultrafast");
      expect(on.stderr).toBe("");
      expect(on.status).toBe(0);
      expect(parse(on.after)).toEqual({
        tier: { openai: "ultrafast", anthropic: "none" },
        advisor: { enabled: true },
      });

      const off = spawnToggle(home, "--ultrafast");
      expect(off.stderr).toBe("");
      expect(off.status).toBe(0);
      expect(off.after).toBe(CONFIG);
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("spawned docks-kit --fast", () => {
  it.each([
    [
      "tier: null",
      "# user note\ntier: null\nadvisor:\n  enabled: true\n",
      { tier: { openai: "priority" }, advisor: { enabled: true } },
    ],
    [
      "tier: !!null",
      "tier: !!null\nadvisor:\n  enabled: true\n",
      { tier: { openai: "priority" }, advisor: { enabled: true } },
    ],
    [
      "an empty tier with a custom tag, which Bun reads as null",
      "tier: !custom\nadvisor:\n  enabled: true\n",
      { tier: { openai: "priority" }, advisor: { enabled: true } },
    ],
    [
      "a tier alias of an anchored null, with a comment on the alias",
      "unset: &a null\ntier: *a # keep me\n",
      { unset: null, tier: { openai: "priority" } },
    ],
    [
      "an ignored serviceTier beside tier: null",
      "serviceTier: none\ntier: null\n",
      { serviceTier: "none", tier: { openai: "priority" } },
    ],
    [
      "serviceTier: priority beside an explicit tier.openai",
      "serviceTier: priority\ntier:\n  openai: none\n",
      { serviceTier: "priority", tier: { openai: "priority" } },
    ],
  ])(
    "turns fast on for %s and keeps the other keys",
    (_name, config, expected) => {
      const run = spawnFast(config);

      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("tier.openai none -> priority");
      expect(parse(run.after)).toEqual(expected);
      for (const comment of config.match(/#.*$/gm) ?? []) expect(run.after).toContain(comment);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "turns fast on beside a cyclic alias and keeps it",
    () => {
      const run = spawnFast("tier: null\nmetadata: &m\n  self: *m\n");

      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(parse(run.after).tier).toEqual({ openai: "priority" });
      expect(run.after).toContain("self: *m");
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    ["an anchored null tier with an alias", "tier: &a null\nx: *a\n", REWRITE_REFUSAL("priority")],
    [
      "a rewrite that splits a shared object, which omp's settings migration changes in place",
      "selector: &k grep\ntier: &k null\ngrep: &shared {}\nglob: *shared\n'null': &separate {}\n? *k\n: *separate\nsearch:\n  enabled: false\n",
      REWRITE_REFUSAL("priority"),
    ],
    [
      "a rewrite that turns a two-node cycle into a one-node cycle",
      "selector: &k metadata\ntier: &k null\nmetadata: &two { self: { self: *two } }\n'null': &one { self: *one }\n? *k\n: *one\n",
      REWRITE_REFUSAL("priority"),
    ],
    [
      "a verbatim-tagged null tier, which Bun reads as a string",
      "tier: !<tag:yaml.org,2002:null> null\n",
      "omp config.yml key 'tier' must be a mapping",
    ],
    [
      "a verbatim-tagged label beside tier: null",
      "tier: null\nlabel: !<tag:yaml.org,2002:int> 123\n",
      REWRITE_REFUSAL("priority"),
    ],
    [
      "a verbatim-tagged label beside tier: {}",
      "tier: {}\nlabel: !<tag:yaml.org,2002:int> 123\n",
      REWRITE_REFUSAL("priority"),
    ],
    [
      "a repeated anchor name that the rewrite rebinds from null to .inf",
      "session:\n  warnCost: &a .inf\ntier: &a null\nother: &a\n  warn: *a\n",
      REWRITE_REFUSAL("priority"),
    ],
    [
      "an alias without an anchor, which Bun rejects",
      "tier: null\nother: *missing\n",
      "Unresolved alias",
    ],
    [
      "serviceTier: openai-only beside tier: null",
      "serviceTier: openai-only\ntier: null\n",
      LEGACY_REFUSAL,
    ],
    [
      "a legacy serviceTier with an alias",
      "serviceTier: &old priority\ntier:\n  advisor: *old\n",
      LEGACY_REFUSAL,
    ],
    [
      "an anchor name that the rewrite moves to an earlier fallback-chain key",
      "selector: &k openai-codex/gpt-6.2-sol:hi\ntier: &k null\nchains:\n  ? *k\n  : [a]\n  openai-codex/gpt-6.2-sol:high: [b]\n  'null': [a]\n  openai-codex/gpt-6.2-sol:hi: [a]\n",
      REWRITE_REFUSAL("priority"),
    ],
  ])(
    "exits 2 for %s and leaves config.yml unchanged",
    (_name, config, message) => {
      const run = spawnFast(config);

      expect(run.status).toBe(2);
      expect(`${run.stdout}${run.stderr}`).toContain(message);
      expect(run.after).toBe(config);
    },
    SPAWN_TIMEOUT_MS,
  );
});
