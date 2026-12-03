import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/payload", () => ({
  payloadText: () => "# omp\n",
  payloadDisplayPath: (path: string) => `embedded:${path}`,
}));

import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import type { Ctx } from "../../src/engine-native";
import { syncWholeFile } from "../../src/engine-native/ompFileDeploy";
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

describe("omp whole-file sync", () => {
  it("backs up a target that another writer creates after the comparison probe", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-file-deploy-"));
    roots.push(root);
    const target = join(root, "AGENTS.md");
    const ctx = {
      dryRun: false,
      services: makeEngineServices({ sinks: { stderr: () => {}, stdout: () => {} } }),
      nextStepTriggers: { ompRestart: false },
    } as unknown as Ctx;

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
