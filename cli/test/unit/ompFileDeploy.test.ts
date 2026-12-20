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
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/payload", () => ({
  payloadText: () => "# omp\n",
  payloadDisplayPath: (path: string) => `embedded:${path}`,
}));

import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, FileSystem, Layer, Option, Result } from "effect";
import { systemError } from "effect/PlatformError";
import type { Ctx } from "../../src/engine-native";
import { syncMergedYaml, syncWholeFile } from "../../src/engine-native/ompFileDeploy";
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

type WriteFault = "half write" | "failed rename";

const injectedFault = (method: string, path: string) =>
  systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`EIO: injected fault, ${method} '${path}'`), { code: "EIO" }),
  });

const filesFailingWith = (fault: WriteFault) =>
  Layer.unwrap(
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.layerNoop({
        ...real,
        writeFile: (path, data, options) =>
          fault === "half write"
            ? real
                .writeFile(path, data.subarray(0, data.length >> 1), options)
                .pipe(Effect.andThen(Effect.fail(injectedFault("writeFile", path))))
            : real.writeFile(path, data, options),
        writeFileString: (path, data, options) =>
          fault === "half write"
            ? real
                .writeFileString(path, data.slice(0, data.length >> 1), options)
                .pipe(Effect.andThen(Effect.fail(injectedFault("writeFileString", path))))
            : real.writeFileString(path, data, options),
        rename: (from, to) =>
          fault === "failed rename"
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

const syncConfig = (target: string) =>
  syncMergedYaml(ctx, "SoT/.omp/config.yml", target, (sotText) => Result.succeed(sotText));

const syncAgents = (target: string) =>
  syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced");

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-file-deploy-"));
  roots.push(root);
  return root;
}

const ctx = {
  dryRun: false,
  services: makeEngineServices({ sinks: { stderr: () => {}, stdout: () => {} } }),
  nextStepTriggers: { ompRestart: false },
} as unknown as Ctx;

describe("omp deploy under a failed write", () => {
  it.each<WriteFault>(["half write", "failed rename"])(
    "keeps the old whole file and leaves no partial file after a %s",
    async (fault) => {
      const root = makeRoot();
      const target = join(root, "AGENTS.md");
      writeFileSync(target, "user bytes\n");

      const exit = await Effect.runPromiseExit(
        syncWholeFile(ctx, "SoT/.omp/AGENTS.md", target, "already", "synced").pipe(
          Effect.provide(filesFailingWith(fault)),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("user bytes\n");
      expect(readdirSync(root).sort()).toEqual(["AGENTS.md", "AGENTS.md.bak"]);
    },
  );

  it("keeps a config created after the read instead of replacing it with stale output", async () => {
    const target = join(makeRoot(), "config.yml");
    const result = await Effect.runPromise(
      Effect.result(
        syncConfig(target).pipe(Effect.provide(writerAfterFirstProbe(target, "user: 2\n"))),
      ),
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "OmpTargetRefused", message: expect.stringContaining(target) },
    });
    expect(readFileSync(target, "utf8")).toBe("user: 2\n");
    expect(existsSync(`${target}.bak`)).toBe(false);
  });

  it.each<WriteFault>(["half write", "failed rename"])(
    "installs no partial merged file after a %s",
    async (fault) => {
      const root = makeRoot();
      const target = join(root, "config.yml");

      const exit = await Effect.runPromiseExit(
        syncMergedYaml(ctx, "SoT/.omp/config.yml", target, (sotText) =>
          Result.succeed(sotText),
        ).pipe(Effect.provide(filesFailingWith(fault))),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(readdirSync(root)).toEqual([]);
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
      syncMergedYaml(ctx, "SoT/.omp/config.yml", target, (sot, deployed) =>
        Result.succeed(`${deployed}${sot}`),
      ).pipe(Effect.provide(filesOwnedByAnotherUser(target, [], true))),
    );

    expect(merged).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("user: 1\n# omp\n");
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
});
