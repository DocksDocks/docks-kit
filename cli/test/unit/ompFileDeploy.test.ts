import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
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
import { Effect, Exit, FileSystem, Layer, Result } from "effect";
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

      expect(failure._tag).toBe("OmpTargetReadOnly");
      expect(failure.message).toContain(`${target} is read-only`);
      expect(readFileSync(target, "utf8")).toBe("user bytes\n");
      expect(statSync(target).mode & 0o777).toBe(0o444);
    },
  );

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
