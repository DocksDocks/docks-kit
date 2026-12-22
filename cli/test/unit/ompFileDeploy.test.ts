import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/payload", () => ({
  payloadText: (path: string) => (path === "SoT/.omp/config.yml" ? "managed: true\n" : "# omp\n"),
  payloadDisplayPath: (path: string) => `embedded:${path}`,
}));

import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, FileSystem, Layer, Option, Result } from "effect";
import { systemError } from "effect/PlatformError";
import type { Ctx } from "../../src/engine-native";
import { errnoCode } from "../../src/engine-native/errorText";
import { nodeError, readBytesIfExists, readTextIfExists } from "../../src/engine-native/fileText";
import {
  deployYaml,
  prepareMergedYaml,
  prepareOmpConfig,
  syncMergedYaml,
  syncWholeFile,
} from "../../src/engine-native/ompFileDeploy";
import { makeEngineServices } from "../../src/engine-native/services";

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * The real file system, except that the first `stat` of `target` writes
 * `bytes` there after it reported the target absent: another writer creates
 * the file between the comparison probe and the backup probe.
 */
const writerAfterFirstProbe = (target: string, bytes: string) => {
  let probes = 0;
  return Layer.unwrap(
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.layerNoop({
        ...real,
        stat: (path) => {
          if (path !== target || probes++ > 0) return real.stat(path);
          return real
            .stat(path)
            .pipe(Effect.ensuring(Effect.sync(() => writeFileSync(target, bytes))));
        },
      }),
    ),
  ).pipe(Layer.provide(BunServices.layer));
};

const writerBeforePublication = (target: string, bytes: string) =>
  Layer.unwrap(
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.layerNoop({
        ...real,
        writeFile: (path, data, options) =>
          real
            .writeFile(path, data, options)
            .pipe(Effect.andThen(Effect.sync(() => writeFileSync(target, bytes, { flag: "wx" })))),
      }),
    ),
  ).pipe(Layer.provide(BunServices.layer));

type WriteFault = "half write" | "failed rename" | "failed link" | "failed stat";

const injectedFault = (method: string, path: string) =>
  systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`EIO: injected fault, ${method} '${path}'`), { code: "EIO" }),
  });

const filesFailingWith = (fault: WriteFault, matchesPath: (path: string) => boolean = () => true) =>
  Layer.unwrap(
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.layerNoop({
        ...real,
        stat: (path) =>
          fault === "failed stat" && matchesPath(path)
            ? Effect.fail(injectedFault("stat", path))
            : real.stat(path),
        writeFile: (path, data, options) =>
          fault === "half write" && matchesPath(path)
            ? real
                .writeFile(path, data.subarray(0, data.length >> 1), options)
                .pipe(Effect.andThen(Effect.fail(injectedFault("writeFile", path))))
            : real.writeFile(path, data, options),
        writeFileString: (path, data, options) =>
          fault === "half write" && matchesPath(path)
            ? real
                .writeFileString(path, data.slice(0, data.length >> 1), options)
                .pipe(Effect.andThen(Effect.fail(injectedFault("writeFileString", path))))
            : real.writeFileString(path, data, options),
        link: (from, to) =>
          fault === "failed link" && matchesPath(from)
            ? Effect.fail(injectedFault("link", from))
            : real.link(from, to),
        rename: (from, to) =>
          fault === "failed rename" && matchesPath(from)
            ? Effect.fail(injectedFault("rename", from))
            : real.rename(from, to),
      }),
    ),
  ).pipe(Layer.provide(BunServices.layer));

const OTHER_OWNER = { uid: 4242, gid: 4243 } as const;

const filesOwnedByAnotherUser = (owned: string, chowns: Array<string>, chownDenied: boolean) =>
  Layer.unwrap(
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.layerNoop({
        ...real,
        stat: (path) =>
          real.stat(path).pipe(
            Effect.map((info) =>
              path === owned
                ? {
                    ...info,
                    uid: Option.some(OTHER_OWNER.uid),
                    gid: Option.some(OTHER_OWNER.gid),
                  }
                : info,
            ),
          ),
        chown: (path) =>
          chownDenied
            ? Effect.fail(
                systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "chown",
                  pathOrDescriptor: path,
                  cause: Object.assign(new Error(`EPERM: injected fault, chown '${path}'`), {
                    code: "EPERM",
                  }),
                }),
              )
            : Effect.sync(() => void chowns.push(path)),
      }),
    ),
  ).pipe(Layer.provide(BunServices.layer));

const syncConfig = (target: string, run = ctx) =>
  Effect.flatMap(prepareOmpConfig(target), (config) => deployYaml(run, config));

const syncAgents = (target: string) =>
  syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced");

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-file-deploy-"));
  roots.push(root);
  return root;
}

const ctx: Ctx = {
  home: tmpdir(),
  repoDir: tmpdir(),
  verbose: false,
  failures: [],
  dryRun: false,
  services: makeEngineServices({ sinks: { stderr: () => {}, stdout: () => {} } }),
  nextStepTriggers: { ompRestart: false },
};

describe.skipIf(process.platform === "win32")("first config install through symbolic links", () => {
  it.each(["relative", "absolute", "alias before .."])(
    "installs at the missing file and keeps both links: %s",
    async (kind) => {
      const root = makeRoot();
      const target = join(root, "config.yml");
      const middle = join(root, "links", "middle");
      const file = join(root, "store", "config.yml");
      mkdirSync(join(root, "links"));
      mkdirSync(join(root, "store", "child"), { recursive: true });
      symlinkSync("links/middle", target);
      if (kind === "alias before ..") {
        symlinkSync("../store/child", join(root, "links", "alias"));
        symlinkSync("alias/../config.yml", middle);
      } else {
        symlinkSync(kind === "absolute" ? file : "../store/config.yml", middle);
      }

      await Effect.runPromise(syncConfig(target).pipe(Effect.provide(BunServices.layer)));

      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(lstatSync(middle).isSymbolicLink()).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("managed: true\n");
      expect(readFileSync(target, "utf8")).toBe("managed: true\n");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    },
  );

  it("reports a link loop without replacing either link", async () => {
    const root = makeRoot();
    const target = join(root, "config.yml");
    const middle = join(root, "middle");
    symlinkSync("middle", target);
    symlinkSync("config.yml", middle);

    const error = await Effect.runPromise(
      Effect.flip(syncConfig(target).pipe(Effect.provide(BunServices.layer))),
    );

    expect(error._tag).toBe("PlatformError");
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(lstatSync(middle).isSymbolicLink()).toBe(true);
    expect(readdirSync(root).sort()).toEqual(["config.yml", "middle"]);
  });
});

describe("omp deploy under a failed write", () => {
  it.each<WriteFault>(["half write", "failed rename"])(
    "keeps the old whole file and leaves no partial file after a %s",
    async (fault) => {
      const root = makeRoot();
      const target = join(root, "AGENTS.md");
      writeFileSync(target, "user bytes\n");

      const exit = await Effect.runPromiseExit(
        syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced").pipe(
          Effect.provide(filesFailingWith(fault, (path) => !path.includes(".bak"))),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("user bytes\n");
      expect(readdirSync(root).sort()).toEqual(["AGENTS.md", "AGENTS.md.bak"]);
    },
  );

  it.each<WriteFault>(["half write", "failed rename"])(
    "keeps the prior backup and whole file when backup write fails with %s",
    async (fault) => {
      const root = makeRoot();
      const target = join(root, "AGENTS.md");
      const backup = `${target}.bak`;
      writeFileSync(target, "user bytes\n");
      writeFileSync(backup, "prior backup\n");

      const exit = await Effect.runPromiseExit(
        syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced").pipe(
          Effect.provide(filesFailingWith(fault)),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("user bytes\n");
      expect(readFileSync(backup, "utf8")).toBe("prior backup\n");
      expect(readdirSync(root).sort()).toEqual(["AGENTS.md", "AGENTS.md.bak"]);
    },
  );

  it.each([
    ["transient", 1],
    ["persistent", 2],
  ] as const)("keeps the installed config after a %s cleanup error", async (_kind, failures) => {
    const root = makeRoot();
    const target = join(root, "config.yml");
    const log: Array<string> = [];
    const run: Ctx = {
      ...ctx,
      home: root,
      repoDir: root,
      services: makeEngineServices({ sinks: { stderr: (chunk) => log.push(chunk) } }),
      nextStepTriggers: { ompRestart: false },
      failures: [],
    };
    const published: Array<string> = [];
    const files = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          remove: (path, options) =>
            Effect.suspend(() => {
              if (!path.startsWith(`${target}.`) || !path.endsWith(".tmp")) {
                return real.remove(path, options);
              }
              published.push(readFileSync(target, "utf8"));
              return published.length <= failures
                ? Effect.fail(injectedFault("remove", path))
                : real.remove(path, options);
            }),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const result = await Effect.runPromise(
      Effect.result(syncConfig(target, run).pipe(Effect.provide(files))),
    );

    expect(published).toEqual(["managed: true\n", "managed: true\n"]);
    expect(readFileSync(target, "utf8")).toBe("managed: true\n");
    if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
    const names = readdirSync(root).sort();
    expect(names).toEqual(
      failures === 1
        ? ["config.yml"]
        : ["config.yml", expect.stringMatching(/^config\.yml\..+\.tmp$/)],
    );
    expect(result).toMatchObject({ _tag: "Success" });
    expect(log.join("")).toContain("omp config.yml installed");
    expect(run.nextStepTriggers.ompRestart).toBe(true);
  });

  it("propagates a cleanup defect after publishing the complete config", async () => {
    const root = makeRoot();
    const target = join(root, "config.yml");
    const defect = new Error("cleanup defect");
    const files = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({ ...real, remove: () => Effect.die(defect) }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await expect(Effect.runPromise(syncConfig(target).pipe(Effect.provide(files)))).rejects.toThrow(
      defect,
    );
    expect(readFileSync(target, "utf8")).toBe("managed: true\n");
  });

  it.skipIf(process.platform === "win32")(
    "keeps the models link when only readLink can resolve the destination",
    async () => {
      const root = makeRoot();
      const target = join(root, "models.yml");
      const file = join(root, "other.yml");
      writeFileSync(file, "old: 1\n");
      symlinkSync("other.yml", target);
      const files = Layer.unwrap(
        Effect.map(FileSystem.FileSystem, (real) =>
          FileSystem.layerNoop({
            ...real,
            realPath: (path) => Effect.fail(injectedFault("realPath", path)),
          }),
        ),
      ).pipe(Layer.provide(BunServices.layer));

      const install = syncMergedYaml(ctx, "SoT/.omp/models.yml", target, (text) =>
        Result.succeed(text),
      );
      await Effect.runPromise(install.pipe(Effect.provide(files)));

      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("# omp\n");
    },
  );

  it.each(["user: 1\n", "managed: true\n"])(
    "keeps an edit and the previous backup when the prepared snapshot was %j",
    async (original) => {
      const target = join(makeRoot(), "config.yml");
      writeFileSync(target, original);
      writeFileSync(`${target}.bak`, "earlier: backup\n");
      const plan = await Effect.runPromise(
        prepareOmpConfig(target).pipe(Effect.provide(BunServices.layer)),
      );
      writeFileSync(target, "user: 2\n");
      const result = await Effect.runPromise(
        Effect.result(deployYaml(ctx, plan).pipe(Effect.provide(BunServices.layer))),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "OmpTargetRefused",
          message: expect.stringContaining(`${target} changed during sync`),
        },
      });
      expect(readFileSync(target, "utf8")).toBe("user: 2\n");
      expect(readFileSync(`${target}.bak`, "utf8")).toBe("earlier: backup\n");
    },
  );

  it.each([
    ["after the read", writerAfterFirstProbe],
    ["during the temporary write", writerBeforePublication],
  ] as const)(
    "keeps a config created %s instead of replacing it with stale output",
    async (_when, writer) => {
      const root = makeRoot();
      const target = join(root, "config.yml");
      const result = await Effect.runPromise(
        Effect.result(syncConfig(target).pipe(Effect.provide(writer(target, "user: 2\n")))),
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "OmpTargetRefused",
          message: expect.stringContaining(
            `${target} changed during sync. Check the file, then run docks-kit sync again`,
          ),
        },
      });
      expect(readFileSync(target, "utf8")).toBe("user: 2\n");
      expect(existsSync(`${target}.bak`)).toBe(false);
      expect(readdirSync(root)).toEqual(["config.yml"]);
    },
  );

  it.each([
    ["config.yml", "failed stat"],
    ["config.yml", "half write"],
    ["config.yml", "failed link"],
    ["models.yml", "failed stat"],
    ["models.yml", "half write"],
    ["models.yml", "failed link"],
  ] as const)("installs no partial %s after a %s", async (file, fault) => {
    const root = makeRoot();
    const target = join(root, file);
    const install =
      file === "config.yml"
        ? syncConfig(target)
        : syncMergedYaml(ctx, "SoT/.omp/models.yml", target, (sotText) => Result.succeed(sotText));
    const outcome = await Effect.runPromise(
      Effect.result(install.pipe(Effect.provide(filesFailingWith(fault)))),
    );

    expect(outcome).toMatchObject({ _tag: "Failure", failure: { reason: { _tag: "Unknown" } } });
    expect(readdirSync(root)).toEqual([]);
  });

  it("keeps a models.yml created during the temporary write instead of overwriting it", async () => {
    const root = makeRoot();
    const target = join(root, "models.yml");
    const install = syncMergedYaml(ctx, "SoT/.omp/models.yml", target, (sotText) =>
      Result.succeed(sotText),
    );
    const result = await Effect.runPromise(
      Effect.result(install.pipe(Effect.provide(writerBeforePublication(target, "user: 2\n")))),
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpTargetRefused",
        message: expect.stringContaining(
          `${target} changed during sync. Check the file, then run docks-kit sync again`,
        ),
      },
    });
    expect(readFileSync(target, "utf8")).toBe("user: 2\n");
    expect(existsSync(`${target}.bak`)).toBe(false);
    expect(readdirSync(root)).toEqual(["models.yml"]);
  });

  it.each(["config.yml", "models.yml"] as const)(
    "preserves exact non-UTF-8 bytes in %s.bak",
    async (file) => {
      const root = makeRoot();
      const target = join(root, file);
      const raw = Buffer.from([
        0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a, 0x75, 0x73, 0x65, 0x72, 0x3a, 0x20, 0x31, 0x0a,
      ]);
      writeFileSync(target, raw);

      const effect =
        file === "config.yml"
          ? syncConfig(target)
          : syncMergedYaml(ctx, "SoT/.omp/models.yml", target, (sotText) =>
              Result.succeed(sotText),
            );
      await Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

      expect(readFileSync(`${target}.bak`).equals(raw)).toBe(true);
    },
  );

  it.each(["config.yml", "models.yml"] as const)(
    "refuses %s deployment and preserves a concurrent edit made immediately after the backup rename",
    async (file) => {
      const root = makeRoot();
      const target = join(root, file);
      writeFileSync(target, "user: 1\n");

      let edited = false;
      const editorAfterBackupRename = Layer.unwrap(
        Effect.map(FileSystem.FileSystem, (real) =>
          FileSystem.layerNoop({
            ...real,
            rename: (from, to) =>
              real.rename(from, to).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (!edited && resolve(to) === resolve(`${target}.bak`)) {
                      edited = true;
                      writeFileSync(target, "user: EDITED\n");
                    }
                  }),
                ),
              ),
          }),
        ),
      ).pipe(Layer.provide(BunServices.layer));

      const effect =
        file === "config.yml"
          ? syncConfig(target)
          : syncMergedYaml(ctx, "SoT/.omp/models.yml", target, (sotText) =>
              Result.succeed(sotText),
            );
      const result = await Effect.runPromise(
        Effect.result(effect.pipe(Effect.provide(editorAfterBackupRename))),
      );

      expect(edited).toBe(true);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "OmpTargetRefused",
          message: expect.stringContaining(`${target} changed during sync`),
        },
      });
      expect(readFileSync(target, "utf8")).toBe("user: EDITED\n");
      expect(readFileSync(`${target}.bak`, "utf8")).toBe("user: 1\n");
    },
  );

  it.each(["config.yml", "models.yml"] as const)(
    "refuses %s deployment when raw non-UTF-8 bytes change between preflight and deploy",
    async (file) => {
      const root = makeRoot();
      const target = join(root, file);
      const original = Buffer.from([
        0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a, 0x75, 0x73, 0x65, 0x72, 0x3a, 0x20, 0x31, 0x0a,
      ]);
      const edited = Buffer.from([
        0x23, 0x20, 0x63, 0x61, 0x66, 0xe8, 0x0a, 0x75, 0x73, 0x65, 0x72, 0x3a, 0x20, 0x31, 0x0a,
      ]);
      writeFileSync(target, original);
      writeFileSync(`${target}.bak`, "earlier: backup\n");

      const plan = await Effect.runPromise(
        (file === "config.yml"
          ? prepareOmpConfig(target)
          : prepareMergedYaml("SoT/.omp/models.yml", target, (sotText) => Result.succeed(sotText))
        ).pipe(Effect.provide(BunServices.layer)),
      );
      writeFileSync(target, edited);

      const result = await Effect.runPromise(
        Effect.result(deployYaml(ctx, plan).pipe(Effect.provide(BunServices.layer))),
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "OmpTargetRefused",
          message: expect.stringContaining(`${target} changed during sync`),
        },
      });
      expect(readFileSync(target).equals(edited)).toBe(true);
      expect(readFileSync(`${target}.bak`, "utf8")).toBe("earlier: backup\n");
    },
  );
});

describe("omp whole-file sync", () => {
  it.skipIf(process.platform === "win32")(
    "refuses a read-only whole file, names it, and keeps it",
    async () => {
      const root = makeRoot();
      const target = join(root, "AGENTS.md");
      writeFileSync(target, "user bytes\n");
      chmodSync(target, 0o444);

      const failure = await Effect.runPromise(
        Effect.flip(
          syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced").pipe(
            Effect.provide(BunServices.layer),
          ),
        ),
      );

      expect(failure._tag).toBe("OmpTargetRefused");
      expect(failure.message).toContain(`${target} is read-only`);
      expect(readFileSync(target, "utf8")).toBe("user bytes\n");
      expect(statSync(target).mode & 0o777).toBe(0o444);
    },
  );

  it("refuses a whole file whose owner sync cannot keep, and keeps the old file", async () => {
    const root = makeRoot();
    const target = join(root, "AGENTS.md");
    writeFileSync(target, "user bytes\n");

    const failure = await Effect.runPromise(
      Effect.flip(
        syncAgents(target).pipe(Effect.provide(filesOwnedByAnotherUser(target, [], true))),
      ),
    );

    expect(failure._tag).toBe("OmpTargetRefused");
    expect(failure.message).toContain(`${target} has an owner or group that sync cannot keep`);
    expect(readFileSync(target, "utf8")).toBe("user bytes\n");
    expect(readdirSync(root).sort()).toEqual(["AGENTS.md", "AGENTS.md.bak"]);
  });

  it("replaces a whole file of the same owner without an owner call", async () => {
    const root = makeRoot();
    const target = join(root, "AGENTS.md");
    writeFileSync(target, "user bytes\n");
    const chowns: Array<string> = [];

    await Effect.runPromise(
      syncAgents(target).pipe(Effect.provide(filesOwnedByAnotherUser("", chowns, true))),
    );

    expect(chowns).toEqual([]);
    expect(readFileSync(target, "utf8")).toBe("# omp\n");
  });

  it("merges a config.yml whose owner sync cannot keep, as at the base, under the sync user", async () => {
    const root = makeRoot();
    const target = join(root, "config.yml");
    writeFileSync(target, "user: 1\n");

    const merged = await Effect.runPromise(
      syncConfig(target).pipe(Effect.provide(filesOwnedByAnotherUser(target, [], true))),
    );

    expect(merged).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("managed: true\nuser: 1\n");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a whole file with a second hard link and keeps both names",
    async () => {
      const root = makeRoot();
      const target = join(root, "AGENTS.md");
      writeFileSync(target, "user bytes\n");
      linkSync(target, join(root, "dotfiles-AGENTS.md"));

      const failure = await Effect.runPromise(
        Effect.flip(syncAgents(target).pipe(Effect.provide(BunServices.layer))),
      );

      expect(failure._tag).toBe("OmpTargetRefused");
      expect(failure.message).toContain(`${target} has more than one hard link`);
      expect(readFileSync(target, "utf8")).toBe("user bytes\n");
      expect(readFileSync(join(root, "dotfiles-AGENTS.md"), "utf8")).toBe("user bytes\n");
    },
  );

  describe.skipIf(process.platform === "win32")("a whole file behind a symbolic link", () => {
    const dotfiles = (root: string): string => {
      mkdirSync(join(root, "dotfiles"));
      return join(root, "dotfiles", "AGENTS.md");
    };

    it.each([
      ["a file", (real: string, root: string) => symlinkSync(real, join(root, "AGENTS.md"))],
      [
        "a link to a file",
        (real: string, root: string) => {
          symlinkSync(real, join(root, "dotfiles", "middle"));
          symlinkSync(join(root, "dotfiles", "middle"), join(root, "AGENTS.md"));
        },
      ],
    ])("keeps a link to %s and replaces the real target", async (_kind, link) => {
      const root = makeRoot();
      const real = dotfiles(root);
      writeFileSync(real, "user bytes\n");
      link(real, root);

      await Effect.runPromise(
        syncAgents(join(root, "AGENTS.md")).pipe(Effect.provide(BunServices.layer)),
      );

      expect(lstatSync(join(root, "AGENTS.md")).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toBe("# omp\n");
    });

    it("creates the missing target of a broken link and keeps the link", async () => {
      const root = makeRoot();
      const real = dotfiles(root);
      symlinkSync(real, join(root, "AGENTS.md"));

      await Effect.runPromise(
        syncAgents(join(root, "AGENTS.md")).pipe(Effect.provide(BunServices.layer)),
      );

      expect(lstatSync(join(root, "AGENTS.md")).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toBe("# omp\n");
    });

    it.each([
      ["is read-only", (real: string) => chmodSync(real, 0o444)],
      ["has more than one hard link", (real: string) => linkSync(real, `${real}.second`)],
    ])("refuses a link whose real target %s", async (refusal, prepare) => {
      const root = makeRoot();
      const real = dotfiles(root);
      writeFileSync(real, "user bytes\n");
      prepare(real);
      const target = join(root, "AGENTS.md");
      symlinkSync(real, target);

      const failure = await Effect.runPromise(
        Effect.flip(syncAgents(target).pipe(Effect.provide(BunServices.layer))),
      );

      expect(failure.message).toContain(`${target} ${refusal}`);
      expect(readFileSync(real, "utf8")).toBe("user bytes\n");
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
    });
  });

  it("backs up a target that another writer creates after the comparison probe", async () => {
    const root = makeRoot();
    const target = join(root, "AGENTS.md");

    await Effect.runPromise(
      syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced").pipe(
        Effect.provide(writerAfterFirstProbe(target, "user bytes\n")),
      ),
    );

    expect(existsSync(`${target}.bak`)).toBe(true);
    expect(readFileSync(`${target}.bak`, "utf8")).toBe("user bytes\n");
    expect(readFileSync(target, "utf8")).toBe("# omp\n");
  });

  it("backs up an intervening edit made between the initial probe and backup", async () => {
    const root = makeRoot();
    const target = join(root, "AGENTS.md");
    writeFileSync(target, "initial bytes\n");
    let reads = 0;
    const editorAfterInitialRead = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readFile: (path) => {
            if (path !== target || reads++ > 0) return real.readFile(path);
            return real
              .readFile(path)
              .pipe(
                Effect.ensuring(Effect.sync(() => writeFileSync(target, "intervening edit\n"))),
              );
          },
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await Effect.runPromise(syncAgents(target).pipe(Effect.provide(editorAfterInitialRead)));

    expect(readFileSync(`${target}.bak`, "utf8")).toBe("intervening edit\n");
    expect(readFileSync(target, "utf8")).toBe("# omp\n");
  });

  it.skipIf(process.platform === "win32")(
    "keeps an existing backup untouched when refusing a read-only or hardlinked target",
    async () => {
      for (const mode of ["readonly", "hardlink"] as const) {
        const root = makeRoot();
        const target = join(root, "AGENTS.md");
        const backup = `${target}.bak`;
        writeFileSync(target, "user bytes\n");
        writeFileSync(backup, "earlier backup\n");
        if (mode === "readonly") chmodSync(target, 0o444);
        else linkSync(target, join(root, "second-link"));

        const failure = await Effect.runPromise(
          Effect.flip(syncAgents(target).pipe(Effect.provide(BunServices.layer))),
        );

        expect(failure._tag).toBe("OmpTargetRefused");
        expect(readFileSync(backup, "utf8")).toBe("earlier backup\n");
      }
    },
  );

  it("propagates read errors in readBytesIfExists, readTextIfExists, and syncMergedYaml", async () => {
    const root = makeRoot();
    const missing = join(root, "missing.yml");
    const regularFile = join(root, "regular");
    writeFileSync(regularFile, "x\n");
    const underFile = join(regularFile, "models.yml");

    expect(
      await Effect.runPromise(readBytesIfExists(missing).pipe(Effect.provide(BunServices.layer))),
    ).toBeUndefined();
    expect(
      await Effect.runPromise(readTextIfExists(underFile).pipe(Effect.provide(BunServices.layer))),
    ).toBeUndefined();

    const target = join(root, "models.yml");
    const failingRead = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readFile: (path) =>
            path === target ? Effect.fail(injectedFault("readFile", path)) : real.readFile(path),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const readFailure = await Effect.runPromise(
      Effect.flip(readTextIfExists(target).pipe(Effect.provide(failingRead))),
    );
    expect(readFailure.reason._tag).toBe("Unknown");

    const mergeFailure = await Effect.runPromise(
      Effect.flip(
        syncMergedYaml(ctx, "SoT/.omp/models.yml", target, (sot) => Result.succeed(sot)).pipe(
          Effect.provide(failingRead),
        ),
      ),
    );
    expect(mergeFailure._tag).toBe("PlatformError");
    expect(existsSync(target)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "propagates ENOTDIR on both stat and readFile in prepareOmpConfig",
    async () => {
      const root = makeRoot();
      const blocker = join(root, "blocker");
      writeFileSync(blocker, "x\n");
      const underFile = join(blocker, "config.yml");

      const statFailure = await Effect.runPromise(
        Effect.flip(prepareOmpConfig(underFile).pipe(Effect.provide(BunServices.layer))),
      );
      expect(statFailure._tag).toBe("PlatformError");
      if (statFailure._tag === "PlatformError") {
        expect(statFailure.reason._tag).toBe("BadResource");
        expect(errnoCode(nodeError(statFailure))).toBe("ENOTDIR");
      }

      const target = join(root, "config.yml");
      writeFileSync(target, "user: 1\n");
      const enotdirOnRead = Layer.unwrap(
        Effect.map(FileSystem.FileSystem, (real) =>
          FileSystem.layerNoop({
            ...real,
            readFile: (path) =>
              path === target
                ? Effect.fail(
                    systemError({
                      _tag: "BadResource",
                      module: "FileSystem",
                      method: "readFile",
                      pathOrDescriptor: path,
                      cause: Object.assign(new Error(`ENOTDIR: not a directory, open '${path}'`), {
                        code: "ENOTDIR",
                      }),
                    }),
                  )
                : real.readFile(path),
          }),
        ),
      ).pipe(Layer.provide(BunServices.layer));

      const readFailure = await Effect.runPromise(
        Effect.flip(prepareOmpConfig(target).pipe(Effect.provide(enotdirOnRead))),
      );
      expect(readFailure._tag).toBe("PlatformError");
      if (readFailure._tag === "PlatformError") {
        expect(readFailure.reason._tag).toBe("BadResource");
        expect(readFailure.reason.method).toBe("readFile");
        expect(errnoCode(nodeError(readFailure))).toBe("ENOTDIR");
      }
    },
  );
});
