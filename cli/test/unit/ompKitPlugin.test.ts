import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Predicate } from "effect";
import { systemError } from "effect/PlatformError";

import type { Ctx } from "../../src/engine-native";
import { DEPENDENCIES } from "../../src/engine-native/deps";
import { p } from "../../src/engine-native/exec";
import { makeLogger } from "../../src/engine-native/logger";
import { KIT_PLUGIN_NAME, kitPluginDir, syncKitPlugin } from "../../src/engine-native/ompKitPlugin";
import { makePlatform, type EngineServices } from "../../src/engine-native/services";
import { KIT_VERSION } from "../../src/kitVersion";
import { kitHome } from "../../src/kitHome";

const KIT_HOME = await Effect.runPromise(kitHome().pipe(Effect.provide(BunServices.layer)));
import { payloadText } from "../../src/payload";
import { TRIGGER_RULE_NAMES } from "../lib/ompTriggerRules";

const roots: Array<string> = [];

function testCtx(dryRun = false, stdout: Array<string> = [], stderr: Array<string> = []): Ctx {
  const root = mkdtempSync(join(tmpdir(), "omp-kit-plugin-"));
  roots.push(root);
  const home = p(root, "home");
  const services: EngineServices = {
    logger: makeLogger({
      stderr: (chunk) => stderr.push(chunk),
      progress: () => {},
      stdout: (chunk) => stdout.push(chunk),
    }),
    platform: makePlatform("linux"),
    deps: {
      spec: (id) => DEPENDENCIES[id],
      probe: vi.fn(() => Effect.succeed({ state: "missing" as const })),
      version: () => Effect.succeed(""),
      path: () => Effect.succeed(""),
      warnMissing: () => Effect.void,
    },
  };
  return {
    repoDir: KIT_HOME,
    home,
    dryRun,
    verbose: false,
    nextStepTriggers: {
      ompRestart: false,
    },
    services,
    failures: [],
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Run the kit plugin pass of `ctx` on the real file system. */
function syncPluginFiles(ctx: Ctx): Promise<void> {
  return Effect.runPromise(syncKitPlugin(ctx).pipe(Effect.provide(BunServices.layer)));
}

describe("omp kit plugin files", () => {
  it("writes the plugin package with the kit version and private modes", async () => {
    const ctx = testCtx();
    await syncPluginFiles(ctx);

    const pluginDir = kitPluginDir(ctx.home);
    const manifest: unknown = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
    if (!Predicate.isObject(manifest)) throw new Error("Expected a plugin package manifest");
    expect(manifest.name).toBe(KIT_PLUGIN_NAME);
    expect(manifest.version).toBe(KIT_VERSION);
    for (const agent of ["code-reviewer", "plan-reviewer"]) {
      expect(readFileSync(join(pluginDir, "agents", `${agent}.md`), "utf8")).toContain(
        `name: ${agent}`,
      );
    }
    expect(readFileSync(join(pluginDir, "extensions", "hygiene.ts"), "utf8")).toBe(
      payloadText("SoT/.omp/plugin/extensions/hygiene.ts"),
    );
    expect(existsSync(join(pluginDir, "skills", "workspace-hygiene", "SKILL.md"))).toBe(true);
    expect(existsSync(join(pluginDir, "commands", "cleanup.md"))).toBe(true);
    for (const name of TRIGGER_RULE_NAMES) {
      const path = `SoT/.omp/plugin/rules/${name}.md` as const;
      expect(readFileSync(join(pluginDir, "rules", `${name}.md`), "utf8")).toBe(payloadText(path));
    }
    expect(ctx.nextStepTriggers.ompRestart).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "keeps files at 0600 and directories at 0700",
    async () => {
      const ctx = testCtx();
      await syncPluginFiles(ctx);

      const pluginDir = kitPluginDir(ctx.home);
      expect(statSync(pluginDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(pluginDir, "extensions")).mode & 0o777).toBe(0o700);
      expect(statSync(join(pluginDir, "package.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(pluginDir, "extensions", "hygiene.ts")).mode & 0o777).toBe(0o600);
    },
  );

  it("removes stale files and empty directories from the plugin directory", async () => {
    const ctx = testCtx();
    const pluginDir = kitPluginDir(ctx.home);
    mkdirSync(join(pluginDir, "extensions"), { recursive: true });
    writeFileSync(join(pluginDir, "extensions", "old.ts"), "export default () => {};\n");
    mkdirSync(join(pluginDir, "retired", "nested"), { recursive: true });
    writeFileSync(join(pluginDir, "retired", "nested", "file.md"), "old\n");

    await syncPluginFiles(ctx);

    expect(existsSync(join(pluginDir, "extensions", "old.ts"))).toBe(false);
    expect(existsSync(join(pluginDir, "retired"))).toBe(false);
    expect(existsSync(join(pluginDir, "extensions", "hygiene.ts"))).toBe(true);
  });

  // A read-only folder refuses the unlink; root and Windows ignore the mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails with the Node error of a stale file that the prune cannot remove",
    async () => {
      const ctx = testCtx();
      const retired = join(kitPluginDir(ctx.home), "retired");
      mkdirSync(retired, { recursive: true });
      const stale = join(retired, "old.md");
      writeFileSync(stale, "old\n");
      chmodSync(retired, 0o500);
      try {
        const exit = await Effect.runPromiseExit(
          syncKitPlugin(ctx).pipe(Effect.provide(BunServices.layer)),
        );

        expect(exit).toMatchObject({
          _tag: "Failure",
          cause: {
            reasons: [
              {
                _tag: "Fail",
                error: {
                  _tag: "PluginFileRemoveFailed",
                  path: stale,
                  message: `EACCES: permission denied, unlink '${stale}'`,
                },
              },
            ],
          },
        });
        expect(existsSync(stale)).toBe(true);
      } finally {
        chmodSync(retired, 0o700);
      }
    },
  );

  it("changes nothing on a second run", async () => {
    const ctx = testCtx();
    await syncPluginFiles(ctx);
    ctx.nextStepTriggers.ompRestart = false;

    await syncPluginFiles(ctx);

    expect(ctx.nextStepTriggers.ompRestart).toBe(false);
  });

  it("names the kit plugin version change when the deployed version differs", async () => {
    const stderr: Array<string> = [];
    const ctx = testCtx(false, [], stderr);
    const pluginDir = kitPluginDir(ctx.home);
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "package.json"), '{ "version": "0.0.1" }\n');

    await syncPluginFiles(ctx);

    expect(stderr.join("")).toContain(
      `omp kit plugin files synced (docks-kit-omp 0.0.1 -> ${KIT_VERSION})`,
    );
  });

  it.skipIf(process.platform === "win32")(
    "replaces a changed file with a new file, not in place, and keeps mode 0600",
    async () => {
      const ctx = testCtx();
      const pluginDir = kitPluginDir(ctx.home);
      const target = join(pluginDir, "extensions", "hygiene.ts");
      mkdirSync(join(pluginDir, "extensions"), { recursive: true });
      writeFileSync(target, "old\n", { mode: 0o600 });
      const before = statSync(target).ino;

      await syncPluginFiles(ctx);

      expect(readFileSync(target, "utf8")).toBe(
        payloadText("SoT/.omp/plugin/extensions/hygiene.ts"),
      );
      expect(statSync(target).ino).not.toBe(before);
      expect(statSync(target).mode & 0o777).toBe(0o600);
    },
  );

  it("previews the plugin folder in one dry-run line and writes nothing", async () => {
    const stdout: Array<string> = [];
    const ctx = testCtx(true, stdout);
    await syncPluginFiles(ctx);

    const pluginDir = kitPluginDir(ctx.home);
    const lines = stdout.join("").split("\n");
    expect(lines.filter((line) => line.startsWith("[dry-run] "))).toEqual([
      `[dry-run] sync embedded:SoT/.omp/plugin/ -> ${pluginDir}`,
    ]);
    expect(existsSync(pluginDir)).toBe(false);
  });

  it("avoids redundant mkdir and chmod on a no-op sync and repairs widened directory permissions", async () => {
    const ctx = testCtx();
    await syncPluginFiles(ctx);

    let mkdirs = 0;
    let chmods = 0;
    const counting = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          makeDirectory: (path, options) => {
            mkdirs += 1;
            return real.makeDirectory(path, options);
          },
          chmod: (path, mode) => {
            chmods += 1;
            return real.chmod(path, mode);
          },
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await Effect.runPromise(syncKitPlugin(ctx).pipe(Effect.provide(counting)));
    expect(mkdirs).toBe(0);
    if (process.platform !== "win32") {
      expect(chmods).toBe(0);
      const extDir = join(kitPluginDir(ctx.home), "extensions");
      chmodSync(extDir, 0o755);
      await syncPluginFiles(ctx);
      expect(statSync(extDir).mode & 0o777).toBe(0o700);
    }
  });

  it("propagates non-missing read errors instead of treating unreadable plugin files as absent", async () => {
    const ctx = testCtx();
    const target = join(kitPluginDir(ctx.home), "extensions", "hygiene.ts");
    const failing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readFile: (path) =>
            path === target
              ? Effect.fail(
                  systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: path,
                    cause: Object.assign(new Error(`EIO: injected fault, read '${path}'`), {
                      code: "EIO",
                    }),
                  }),
                )
              : real.readFile(path),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const failure = await Effect.runPromise(
      Effect.flip(syncKitPlugin(ctx).pipe(Effect.provide(failing))),
    );
    expect(failure._tag).toBe("PlatformError");
  });
});
