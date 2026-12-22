import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Predicate } from "effect";
import { systemError } from "effect/PlatformError";

import type { Ctx } from "../../src/engine-native";
import { DEPENDENCIES } from "../../src/engine-native/deps";
import { p } from "../../src/engine-native/pathJoin";
import { makeLogger } from "../../src/engine-native/logger";
import { KIT_PLUGIN_NAME, kitPluginDir, syncKitPlugin } from "../../src/engine-native/ompKitPlugin";
import { makePlatform, type EngineServices } from "../../src/engine-native/services";
import { KIT_VERSION } from "../../src/kitVersion";
import { kitHome } from "../../src/kitHome";

const KIT_HOME = await Effect.runPromise(kitHome().pipe(Effect.provide(BunServices.layer)));
import { payloadText } from "../../src/payload";
import { TRIGGER_RULE_NAMES } from "../lib/ompTriggerRules";

const roots: Array<string> = [];
const liveProcesses: Array<ChildProcess> = [];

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
  for (const child of liveProcesses.splice(0)) child.kill();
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
    const target = p(kitPluginDir(ctx.home), "extensions", "hygiene.ts");
    const failing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readFile: (path) =>
            resolve(path) === resolve(target)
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

  it.skipIf(process.platform === "win32")(
    "refuses a managed plugin directory symlink without changing the external directory mode",
    async () => {
      const ctx = testCtx();
      const pluginDir = kitPluginDir(ctx.home);
      const external = join(ctx.home, "external-skills");
      mkdirSync(external, { recursive: true });
      chmodSync(external, 0o755);
      mkdirSync(pluginDir, { recursive: true });
      symlinkSync(external, join(pluginDir, "skills"));

      const failure = await Effect.runPromise(
        Effect.flip(syncKitPlugin(ctx).pipe(Effect.provide(BunServices.layer))),
      );

      expect(failure._tag).toBe("OmpTargetRefused");
      expect(statSync(external).mode & 0o777).toBe(0o755);
      expect(readdirSync(external)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "repairs a 0600 managed plugin directory and syncs nested files",
    async () => {
      const ctx = testCtx();
      await syncPluginFiles(ctx);

      const planManager = join(kitPluginDir(ctx.home), "skills", "plan-manager");
      chmodSync(planManager, 0o600);
      try {
        await syncPluginFiles(ctx);

        expect(statSync(planManager).mode & 0o777).toBe(0o700);
        expect(existsSync(join(planManager, "references", "plan-contract.md"))).toBe(true);
      } finally {
        chmodSync(planManager, 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a symlink inside a 0600 managed plugin directory without changing the external directory mode",
    async () => {
      const ctx = testCtx();
      const pluginDir = kitPluginDir(ctx.home);
      const external = join(ctx.home, "external-references");
      const planManager = join(pluginDir, "skills", "plan-manager");
      mkdirSync(external, { recursive: true });
      chmodSync(external, 0o755);
      mkdirSync(planManager, { recursive: true });
      symlinkSync(external, join(planManager, "references"));
      chmodSync(planManager, 0o600);
      try {
        const failure = await Effect.runPromise(
          Effect.flip(syncKitPlugin(ctx).pipe(Effect.provide(BunServices.layer))),
        );

        expect(failure._tag).toBe("OmpTargetRefused");
        expect(statSync(external).mode & 0o777).toBe(0o755);
        expect(readdirSync(external)).toEqual([]);
      } finally {
        chmodSync(planManager, 0o700);
      }
    },
  );

  it("keeps the prior package.json version when an earlier payload file write fails", async () => {
    const ctx = testCtx();
    const pluginDir = kitPluginDir(ctx.home);
    mkdirSync(pluginDir, { recursive: true });
    const manifestPath = join(pluginDir, "package.json");
    writeFileSync(manifestPath, '{ "name": "docks-kit-omp", "version": "0.0.1" }\n');
    const failedTarget = p(pluginDir, "extensions", "hygiene.ts");
    const failing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          rename: (from, to) =>
            resolve(to) === resolve(failedTarget)
              ? Effect.fail(
                  systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                    cause: Object.assign(new Error(`EIO: injected fault, rename '${to}'`), {
                      code: "EIO",
                    }),
                  }),
                )
              : real.rename(from, to),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const failure = await Effect.runPromise(
      Effect.flip(syncKitPlugin(ctx).pipe(Effect.provide(failing))),
    );

    expect(failure._tag).toBe("PlatformError");
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!Predicate.isObject(manifest)) throw new Error("Expected a plugin package manifest");
    expect(manifest.version).toBe("0.0.1");
  });

  it("sweeps stale temporaries for written files even when a later plugin write fails", async () => {
    const ctx = testCtx();
    const pluginDir = kitPluginDir(ctx.home);
    const agentsDir = join(pluginDir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    const { pid: deadPid } = spawnSync(process.execPath, ["-e", ""]);
    if (deadPid === undefined || deadPid < 1) throw new Error("expected an exited pid");
    const stale = join(
      agentsDir,
      `code-reviewer.md.${deadPid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    writeFileSync(stale, "partial");

    const manifestTarget = p(pluginDir, "package.json");
    const failing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          rename: (from, to) =>
            resolve(to) === resolve(manifestTarget)
              ? Effect.fail(
                  systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                    cause: Object.assign(new Error(`EIO: injected fault, rename '${to}'`), {
                      code: "EIO",
                    }),
                  }),
                )
              : real.rename(from, to),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const failure = await Effect.runPromise(
      Effect.flip(syncKitPlugin(ctx).pipe(Effect.provide(failing))),
    );

    expect(failure._tag).toBe("PlatformError");
    expect(existsSync(stale)).toBe(false);
  });

  it("keeps live-PID atomic temporaries during pruneStale while pruning dead-PID temporaries", async () => {
    const ctx = testCtx();
    const pluginDir = kitPluginDir(ctx.home);
    const extDir = join(pluginDir, "extensions");
    mkdirSync(extDir, { recursive: true });
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    liveProcesses.push(child);
    if (child.pid === undefined) throw new Error("expected a live child pid");
    const { pid: deadPid } = spawnSync(process.execPath, ["-e", ""]);
    if (deadPid === undefined || deadPid < 1) throw new Error("expected an exited pid");

    const liveTemp = join(extDir, `hygiene.ts.${child.pid}.${randomBytes(8).toString("hex")}.tmp`);
    const selfTemp = join(
      extDir,
      `hygiene.ts.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const deadTemp = join(extDir, `old.ts.${deadPid}.${randomBytes(8).toString("hex")}.tmp`);
    writeFileSync(liveTemp, "live");
    writeFileSync(selfTemp, "self");
    writeFileSync(deadTemp, "dead");

    await syncPluginFiles(ctx);

    expect(existsSync(liveTemp)).toBe(true);
    expect(existsSync(selfTemp)).toBe(true);
    expect(existsSync(deadTemp)).toBe(false);
  });

  it("keeps a directory that receives a concurrent file after listing during pruneStale", async () => {
    const ctx = testCtx();
    const nested = p(kitPluginDir(ctx.home), "retired", "nested");
    mkdirSync(nested, { recursive: true });
    const raced = join(nested, "new.md");
    let injected = false;
    const racing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readDirectory: (path, options) =>
            real.readDirectory(path, options).pipe(
              Effect.tap((entries) =>
                Effect.sync(() => {
                  if (!injected && resolve(path) === resolve(nested) && entries.length === 0) {
                    injected = true;
                    writeFileSync(raced, "concurrent\n");
                  }
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await Effect.runPromise(syncKitPlugin(ctx).pipe(Effect.provide(racing)));

    expect(injected).toBe(true);
    expect(existsSync(raced)).toBe(true);
    expect(readFileSync(raced, "utf8")).toBe("concurrent\n");
    expect(ctx.nextStepTriggers.ompRestart).toBe(true);
  });

  it("does not mark a no-op sync changed when a directory receives a concurrent file during pruneStale", async () => {
    const ctx = testCtx();
    await syncPluginFiles(ctx);
    ctx.nextStepTriggers.ompRestart = false;

    const nested = p(kitPluginDir(ctx.home), "retired", "nested");
    mkdirSync(nested, { recursive: true });
    const raced = join(nested, "new.md");
    let injected = false;
    const racing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readDirectory: (path, options) =>
            real.readDirectory(path, options).pipe(
              Effect.tap((entries) =>
                Effect.sync(() => {
                  if (!injected && resolve(path) === resolve(nested) && entries.length === 0) {
                    injected = true;
                    writeFileSync(raced, "concurrent\n");
                  }
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await Effect.runPromise(syncKitPlugin(ctx).pipe(Effect.provide(racing)));

    expect(injected).toBe(true);
    expect(existsSync(raced)).toBe(true);
    expect(ctx.nextStepTriggers.ompRestart).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails with PluginFolderRemoveFailed on unrelated folder removal errors",
    async () => {
      const ctx = testCtx();
      const retired = join(kitPluginDir(ctx.home), "retired");
      const nested = join(retired, "nested");
      mkdirSync(nested, { recursive: true });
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
                  _tag: "PluginFolderRemoveFailed",
                  path: nested,
                  message: `EACCES: permission denied, rmdir '${nested}'`,
                },
              },
            ],
          },
        });
        expect(existsSync(nested)).toBe(true);
      } finally {
        chmodSync(retired, 0o700);
      }
    },
  );

  it("fails with PluginFolderRemoveFailed if an empty directory disappears before rmdir", async () => {
    const ctx = testCtx();
    const nested = p(kitPluginDir(ctx.home), "retired", "nested");
    mkdirSync(nested, { recursive: true });
    let removed = false;
    const racing = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readDirectory: (path, options) =>
            real.readDirectory(path, options).pipe(
              Effect.tap((entries) =>
                Effect.sync(() => {
                  if (!removed && resolve(path) === resolve(nested) && entries.length === 0) {
                    removed = true;
                    rmSync(nested, { recursive: true });
                  }
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const exit = await Effect.runPromiseExit(syncKitPlugin(ctx).pipe(Effect.provide(racing)));

    expect(removed).toBe(true);
    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: {
        reasons: [
          {
            _tag: "Fail",
            error: {
              _tag: "PluginFolderRemoveFailed",
              path: nested,
              message: expect.stringContaining("ENOENT"),
            },
          },
        ],
      },
    });
  });
});
