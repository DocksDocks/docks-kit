import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ompPaths, type OmpPaths } from "../../src/engine-native/ompPaths";

let sandbox = "";
let home = "";

/** home is a sandbox directory, never the working directory, so a path joined
 * against the wrong anchor cannot pass by coincidence. */
const paths = (
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = "linux",
): Promise<OmpPaths> =>
  Effect.runPromise(ompPaths({ home, env, platform }).pipe(Effect.provide(BunServices.layer)));

const expectedDefault = (configRoot: string): OmpPaths => ({
  profile: undefined,
  configRoot,
  agentDir: `${configRoot}/agent`,
  dataRoot: configRoot,
});

describe("omp path resolution", () => {
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "docks-omp-paths-"));
    home = join(sandbox, "home");
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("uses the home config root for the default profile with no overrides", async () => {
    expect(await paths({})).toEqual(expectedDefault(`${home}/.omp`));
  });

  it("treats PI_CONFIG_DIR as a root dirname under home, never a working-directory path", async () => {
    expect(await paths({ PI_CONFIG_DIR: ".omp-alt" })).toEqual(expectedDefault(`${home}/.omp-alt`));
    expect(await paths({ PI_CONFIG_DIR: "" })).toEqual(expectedDefault(`${home}/.omp`));
  });

  it("keeps the omp folders that the full-sync receipt stores byte for byte, also for a home that ends in a separator", async () => {
    home = `${home}/`;
    expect(await paths({})).toEqual(expectedDefault(`${home}/.omp`));
    expect(await paths({ PI_CONFIG_DIR: "alt/" })).toEqual(expectedDefault(`${home}/alt/`));
  });

  it("relocates the whole config root under a named profile", async () => {
    expect(await paths({ OMP_PROFILE: "work" })).toEqual({
      profile: "work",
      configRoot: `${home}/.omp/profiles/work`,
      agentDir: `${home}/.omp/profiles/work/agent`,
      dataRoot: `${home}/.omp/profiles/work`,
    });
  });

  it("honors PI_CODING_AGENT_DIR for the default profile and ignores it under a named profile", async () => {
    const override = join(sandbox, "custom-agent");

    expect(await paths({ PI_CODING_AGENT_DIR: override })).toEqual({
      ...expectedDefault(`${home}/.omp`),
      agentDir: override,
    });
    expect((await paths({ PI_CODING_AGENT_DIR: override, OMP_PROFILE: "work" })).agentDir).toBe(
      `${home}/.omp/profiles/work/agent`,
    );
  });

  it("resolves a relative PI_CODING_AGENT_DIR against the working directory", async () => {
    expect((await paths({ PI_CODING_AGENT_DIR: "rel-agent" })).agentDir).toBe(
      resolve(process.cwd(), "rel-agent"),
    );
  });

  it("ignores a default-profile override that equals the PI_PROFILE agent directory", async () => {
    expect(
      await paths({
        OMP_PROFILE: "",
        PI_PROFILE: "work",
        PI_CODING_AGENT_DIR: `${home}/.omp/profiles/work/agent`,
      }),
    ).toEqual(expectedDefault(`${home}/.omp`));
  });

  it("prefers OMP_PROFILE even when empty, and otherwise falls back to PI_PROFILE", async () => {
    expect(await paths({ OMP_PROFILE: "", PI_PROFILE: "legacy" })).toEqual(
      expectedDefault(`${home}/.omp`),
    );
    expect(await paths({ PI_PROFILE: "legacy" })).toEqual({
      profile: "legacy",
      configRoot: `${home}/.omp/profiles/legacy`,
      agentDir: `${home}/.omp/profiles/legacy/agent`,
      dataRoot: `${home}/.omp/profiles/legacy`,
    });
    expect(await paths({ OMP_PROFILE: "primary", PI_PROFILE: "legacy" })).toEqual({
      profile: "primary",
      configRoot: `${home}/.omp/profiles/primary`,
      agentDir: `${home}/.omp/profiles/primary/agent`,
      dataRoot: `${home}/.omp/profiles/primary`,
    });
  });

  it.each(["   ", "default", "..", "trailing.", "Upper", "has space", "CON", "nul.txt"])(
    "degrades the invalid or reserved profile %j to the default paths",
    async (profile) => {
      expect(await paths({ OMP_PROFILE: profile })).toEqual(expectedDefault(`${home}/.omp`));
    },
  );

  it("adopts the XDG data root for the default profile only after its final candidate exists", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(dataHome);

    expect((await paths({ XDG_DATA_HOME: dataHome })).dataRoot).toBe(`${home}/.omp`);

    mkdirSync(join(dataHome, "omp"));
    expect((await paths({ XDG_DATA_HOME: dataHome })).dataRoot).toBe(`${dataHome}/omp`);
  });

  // `fileText.ts pathExists` follows links and counts every failure, ENOTDIR included, as absent.
  it("falls back to the config root when the XDG data home is a regular file", async () => {
    const dataHome = join(sandbox, "xdg-data");
    writeFileSync(dataHome, "");

    expect((await paths({ XDG_DATA_HOME: dataHome })).dataRoot).toBe(`${home}/.omp`);
  });

  it("keeps the agent directory out of XDG even when the data root moves", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(join(dataHome, "omp"), { recursive: true });

    expect(await paths({ XDG_DATA_HOME: dataHome })).toEqual({
      profile: undefined,
      configRoot: `${home}/.omp`,
      agentDir: `${home}/.omp/agent`,
      dataRoot: `${dataHome}/omp`,
    });
  });

  it("keys a named profile on its own XDG profile path and adopts that path", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(join(dataHome, "omp"), { recursive: true });
    const env = { XDG_DATA_HOME: dataHome, OMP_PROFILE: "work" };

    // The base app root exists, but the profile path does not: the profile
    // stays where it was first activated.
    expect((await paths(env)).dataRoot).toBe(`${home}/.omp/profiles/work`);

    mkdirSync(join(dataHome, "omp", "profiles", "work"), { recursive: true });
    expect((await paths(env)).dataRoot).toBe(`${dataHome}/omp/profiles/work`);
  });

  it("disables XDG while a PI_CODING_AGENT_DIR override is active", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(join(dataHome, "omp"), { recursive: true });
    const override = join(sandbox, "custom-agent");

    expect((await paths({ XDG_DATA_HOME: dataHome, PI_CODING_AGENT_DIR: override })).dataRoot).toBe(
      `${home}/.omp`,
    );
  });

  it("normalizes an absolute override that names the default agent directory and keeps XDG", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(join(dataHome, "omp"), { recursive: true });

    expect(
      await paths({ XDG_DATA_HOME: dataHome, PI_CODING_AGENT_DIR: `${home}/.omp/agent/` }),
    ).toEqual({
      profile: undefined,
      configRoot: `${home}/.omp`,
      agentDir: `${home}/.omp/agent`,
      dataRoot: `${dataHome}/omp`,
    });
  });

  it("keeps XDG active when PI_CONFIG_DIR renames the config root", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(join(dataHome, "omp"), { recursive: true });

    expect(await paths({ XDG_DATA_HOME: dataHome, PI_CONFIG_DIR: ".omp-alt" })).toEqual({
      profile: undefined,
      configRoot: `${home}/.omp-alt`,
      agentDir: `${home}/.omp-alt/agent`,
      dataRoot: `${dataHome}/omp`,
    });
  });

  it("ignores XDG outside Linux and macOS", async () => {
    const dataHome = join(sandbox, "xdg-data");
    mkdirSync(join(dataHome, "omp"), { recursive: true });
    const env = { XDG_DATA_HOME: dataHome };

    expect((await paths(env, "darwin")).dataRoot).toBe(`${dataHome}/omp`);
    expect((await paths(env, "win32")).dataRoot).toBe(`${home}/.omp`);
  });
});
