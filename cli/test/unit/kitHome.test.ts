import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { kitHome, resolveKitHome, type KitHomeSources } from "../../src/kitHome";

/** Resolve the kit home of `sources` on the live file system, or on `files`. */
const resolved = (
  sources: KitHomeSources,
  files: Layer.Layer<FileSystem.FileSystem> = BunServices.layer,
) => Effect.runPromise(resolveKitHome(sources).pipe(Effect.provide(files)));

const createKitRoot = (dir: string, ...nestedDirs: string[]): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"docks-kit"}');
  for (const nestedDir of nestedDirs) {
    mkdirSync(join(dir, nestedDir), { recursive: true });
  }
};

describe("kitHome", () => {
  it("rejects a misidentified DOCKS_KIT_HOME rather than falling back to the install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docks-kit-home-"));
    writeFileSync(join(dir, "package.json"), '{"name":"another-package"}');
    const previous = process.env["DOCKS_KIT_HOME"];
    process.env["DOCKS_KIT_HOME"] = dir;
    try {
      await expect(
        Effect.runPromise(kitHome().pipe(Effect.provide(BunServices.layer))),
      ).rejects.toThrow(/is not a docks-kit package root/);
    } finally {
      if (previous === undefined) delete process.env["DOCKS_KIT_HOME"];
      else process.env["DOCKS_KIT_HOME"] = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["a missing manifest", undefined, /does not contain package\.json/],
    ["invalid JSON", "{", /contains invalid JSON/],
  ] as const)(
    "rejects an explicit home with %s even when an install exists",
    async (_case, manifest, error) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-home-")));
      try {
        const invalidRoot = join(dir, "invalid");
        const validRoot = join(dir, "valid");
        mkdirSync(invalidRoot);
        createKitRoot(validRoot, "cli/src");
        if (manifest !== undefined) writeFileSync(join(invalidRoot, "package.json"), manifest);

        await expect(
          resolved({
            env: invalidRoot,
            moduleDir: join(validRoot, "cli", "src"),
            execPath: join(validRoot, "bin", "docks-kit"),
            cwd: validRoot,
          }),
        ).rejects.toThrow(error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("resolveKitHome", () => {
  it("prefers a valid DOCKS_KIT_HOME over every automatic source", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-resolve-")));
    try {
      const envRoot = join(dir, "env");
      const moduleRoot = join(dir, "module");
      const execRoot = join(dir, "exec");
      const cwdRoot = join(dir, "cwd");
      createKitRoot(envRoot);
      createKitRoot(moduleRoot, "src/runtime");
      createKitRoot(execRoot, "bin");
      createKitRoot(cwdRoot, "work/tree");

      expect(
        await resolved({
          env: envRoot,
          moduleDir: join(moduleRoot, "src", "runtime"),
          execPath: join(execRoot, "bin", "docks-kit"),
          cwd: join(cwdRoot, "work", "tree"),
        }),
      ).toBe(envRoot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores a blank DOCKS_KIT_HOME and prefers the running install over the checkout", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-resolve-")));
    try {
      const installRoot = join(dir, "install");
      const checkoutRoot = join(dir, "checkout");
      createKitRoot(installRoot, "cli/src");
      createKitRoot(checkoutRoot, "work/tree");

      expect(
        await resolved({
          env: "",
          moduleDir: join(installRoot, "cli", "src"),
          execPath: join(dir, "bin", "docks-kit"),
          cwd: join(checkoutRoot, "work", "tree"),
        }),
      ).toBe(installRoot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores a non-kit module package and finds the working directory kit root", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-resolve-")));
    try {
      const cwdRoot = join(dir, "checkout");
      const unrelatedRoot = join(dir, "unrelated");
      createKitRoot(cwdRoot, "work/tree");
      mkdirSync(join(unrelatedRoot, "lib"), { recursive: true });
      writeFileSync(join(unrelatedRoot, "package.json"), '{"name":"other-package"}');

      expect(
        await resolved({
          env: undefined,
          moduleDir: join(unrelatedRoot, "lib"),
          execPath: join(dir, "bin", "docks-kit"),
          cwd: join(cwdRoot, "work", "tree"),
        }),
      ).toBe(cwdRoot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the exec path directory when no kit root exists", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-resolve-")));
    try {
      const execPath = join(dir, "runtime", "docks-kit");

      expect(
        await resolved({
          env: undefined,
          moduleDir: join(dir, "virtual", "module"),
          execPath,
          cwd: join(dir, "work", "tree"),
        }),
      ).toBe(dirname(execPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the nearest kit root ancestor", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-resolve-")));
    try {
      const outerRoot = join(dir, "outer");
      const innerRoot = join(outerRoot, "packages", "inner");
      createKitRoot(outerRoot);
      createKitRoot(innerRoot, "cli/src");

      expect(
        await resolved({
          env: undefined,
          moduleDir: join(innerRoot, "cli", "src"),
          execPath: join(dir, "bin", "docks-kit"),
          cwd: join(dir, "work", "tree"),
        }),
      ).toBe(innerRoot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveKitHome file system", () => {
  const manifest = new TextEncoder().encode('{"name":"docks-kit"}');

  it("reads the explicit manifest and each ancestor manifest through the FileSystem service", async () => {
    const reads: Array<string> = [];
    const files = FileSystem.layerNoop({
      readFile: (path) =>
        Effect.sync(() => {
          reads.push(path);
          return manifest;
        }),
    });

    expect(
      await resolved(
        { env: "/kit/env", moduleDir: undefined, execPath: "/bin/docks-kit", cwd: "/" },
        files,
      ),
    ).toBe(resolve("/kit/env"));
    expect(
      await resolved(
        { env: undefined, moduleDir: "/kit/module", execPath: "/bin/docks-kit", cwd: "/" },
        files,
      ),
    ).toBe(resolve("/kit/module"));
    expect(reads).toEqual([
      join(resolve("/kit/env"), "package.json"),
      join(resolve("/kit/module"), "package.json"),
    ]);
  });

  it("gives the current diagnostic when the FileSystem service cannot read the manifest", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "docks-kit-home-")));
    try {
      // A folder in place of the manifest: the read of the FileSystem service fails with EISDIR.
      mkdirSync(join(dir, "package.json"));
      const failure: unknown = await resolved({
        env: dir,
        moduleDir: undefined,
        execPath: join(dir, "bin", "docks-kit"),
        cwd: dir,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure).toMatchObject({
        _tag: "KitHomeInvalid",
        message: expect.stringMatching(/ package\.json cannot be read \(EISDIR\): EISDIR/),
      });
      expect(failure).toHaveProperty(
        "message",
        expect.stringMatching(
          new RegExp(`^DOCKS_KIT_HOME=${dir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} `),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
