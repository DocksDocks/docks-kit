/**
 * `omp plugin list --json` keys marketplace rows on a composite `id`
 * ("<plugin>@<marketplace>") with a `scope`, and npm rows on `name`, with an
 * optional `version` and `path`. The npm rows drive the kit plugin link (the kit links its
 * directory unless the kit plugin entry already resolves to it) and the
 * pi-intercom notice: sync no longer installs, updates, or configures
 * pi-intercom, and it prints one notice while the store lists it.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ProcessArgs = Parameters<HostProcess["Service"]["run"]>;

const mocks = vi.hoisted(() => ({
  payloadText: vi.fn<(path: string) => string>(),
  processRun: vi.fn<(...args: ProcessArgs) => Promise<ProcessResult | HostArgumentRefused>>(),
}));

vi.mock("../../src/payload", () => ({
  payloadText: mocks.payloadText,
  payloadDisplayPath: (path: string) => `embedded:${path}`,
  // The kit plugin files are covered by ompKitPlugin.test.ts.
  payloadPaths: () => [],
}));
vi.mock("../../src/engine-native/bun", async () => {
  // The hoisted factory runs before the static imports of this file.
  const { Effect } = await import("effect");
  return { bunBootstrap: () => Effect.succeed({ kind: "ready", executable: "bun" }) };
});

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import type { Ctx } from "../../src/engine-native";
import { EngineContext } from "../../src/engine-native/engineCtx";
import { HostArgumentRefused, HostProcess, type ProcessResult } from "../../src/engine-native/exec";
import { piIntercomNotice, syncPlugins } from "../../src/engine-native/ompPlugins";
import {
  ompSummary,
  ompSync,
  ompWriteFolders,
  type OmpState,
} from "../../src/engine-native/ompSync";
import {
  makeDependencyManager,
  makeEngineServices,
  makePlatform,
} from "../../src/engine-native/services";
import { OMP_PATH_ENV_KEYS } from "../../src/engine-native/ompPaths";

/** The fixed part of the pi-intercom notice, after the store and the version. */
const NOTICE_TAIL =
  "docks-kit no longer installs or updates pi-intercom. The talk tool of the kit plugin replaces it. pi-intercom 0.19.0 from npm does not load on omp 19.2 or later.";

/** The notice for `store`, with `version` as `version <v>` or `unknown version`. */
function expectedNotice(store: string, version: string): string {
  return `Notice: the omp plugin store ${store} lists pi-intercom, ${version}. ${NOTICE_TAIL}`;
}
const roots: Array<string> = [];
/**
 * `ompSync` resolves its deploy roots from `process.env`, so an ambient
 * override on the developer's machine would send these writes outside the
 * temporary root. Each case starts from a cleared set.
 */
const ORIGINAL_OMP_ENV = new Map(OMP_PATH_ENV_KEYS.map((key) => [key, process.env[key]] as const));

const UNINSTALL_KIT = "plugin uninstall docks-kit-omp";
/** The warning of an unavailable inventory when git is present: the pass still links the kit plugin. */
const INVENTORY_UNAVAILABLE =
  "omp plugin inventory unavailable — the pi-intercom check is skipped until the next sync; sync runs omp plugin link for the kit plugin";
/** The warning of an unavailable inventory when git is missing: the pass changes no plugin. */
const INVENTORY_UNAVAILABLE_NO_GIT =
  "omp plugin inventory unavailable — the pi-intercom check is skipped until the next sync; without git, sync runs no omp plugin change";

/**
 * An inventory whose npm rows hold the kit plugin linked to the kit
 * directory under `root` and the given extra rows.
 */
function inventory(root: string, npm: ReadonlyArray<object> = []): string {
  const kitDir = join(root, ".docks-kit", "omp-plugin");
  mkdirSync(kitDir, { recursive: true });
  return JSON.stringify({
    npm: [...npm, { name: "docks-kit-omp", version: "0.0.0", path: kitDir }],
    marketplace: [],
  });
}
const INVENTORY_EMPTY = JSON.stringify({ npm: [], marketplace: [] });

/** The omp argv that links the kit plugin directory under `root`. */
function kitLink(root: string): string {
  return `plugin link ${root}/.docks-kit/omp-plugin`;
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "docks-omp-inventory-"));
  roots.push(root);
  mkdirSync(join(root, ".omp"), { recursive: true });
  return root;
}

function makeCtx(
  root: string,
  options: {
    missingTool?: "omp" | "git";
    dryRun?: boolean;
    output?: Array<string>;
  } = {},
): Ctx {
  const platform = makePlatform("linux");
  const write = (chunk: string): void => {
    options.output?.push(chunk);
  };
  const services = {
    ...makeEngineServices({ sinks: { stderr: write, stdout: write } }),
    deps: makeDependencyManager(platform, {
      commandExists: (name) => name !== options.missingTool,
      capture: () => Effect.succeed(""),
      which: (name) => `/usr/bin/${name}`,
    }),
    platform,
  };
  return {
    repoDir: join(import.meta.dirname, "..", "..", ".."),
    home: root,
    dryRun: options.dryRun ?? false,
    verbose: false,
    services,
    nextStepTriggers: { ompRestart: false },
    failures: [],
  };
}

/**
 * A process service that answers each `omp` child with `mocks.processRun`.
 * An answer that is a `HostArgumentRefused` fails the run with it.
 */
const recordingProcess = Layer.succeed(
  HostProcess,
  HostProcess.of({
    run: (command, args, options) =>
      Effect.promise(async (): Promise<ProcessResult | HostArgumentRefused> =>
        mocks.processRun(command, args, options),
      ).pipe(
        Effect.flatMap((answer) =>
          answer instanceof HostArgumentRefused ? Effect.fail(answer) : Effect.succeed(answer),
        ),
      ),
  }),
);

/** Run the omp pipeline in the folders that a sync of `ctx` resolves, as `engineSync` does. */
function syncOmp(ctx: Ctx): Promise<OmpState> {
  return Effect.runPromise(
    Effect.flatMap(ompWriteFolders(), ompSync).pipe(
      Effect.provideService(EngineContext, ctx),
      Effect.provide(Layer.mergeAll(BunServices.layer, recordingProcess)),
    ),
  );
}

/** Run the plugin pass on the omp paths that a sync of `ctx` resolves. */
function syncOmpPlugins(ctx: Ctx): Promise<number | undefined> {
  return Effect.runPromise(
    Effect.flatMap(ompWriteFolders(), (paths) => syncPlugins(ctx, paths)).pipe(
      Effect.provideService(EngineContext, ctx),
      Effect.provide(Layer.mergeAll(BunServices.layer, recordingProcess)),
    ),
  );
}

/** Every `omp` argv the pipeline spawned, as one joined string per call. */
function ompCommands(): Array<string> {
  return mocks.processRun.mock.calls.map(([, args]) => args.join(" "));
}

/**
 * Answers each `plugin list --json` call with the next inventory; the last
 * inventory answers every later call. `failingCommand` exits 1.
 */
function respondWithInventory(
  inventories: string | ReadonlyArray<string>,
  failingCommand?: string,
): void {
  const answers = typeof inventories === "string" ? [inventories] : inventories;
  let listCalls = 0;
  mocks.processRun.mockImplementation(async (_cmd: string, args: ReadonlyArray<string>) => {
    const failed = args.join(" ") === failingCommand;
    const list = args[0] === "plugin" && args[1] === "list";
    const stdout = list ? (answers[Math.min(listCalls++, answers.length - 1)] ?? "") : "";
    return {
      error: undefined,
      exitCode: failed ? 1 : 0,
      stdout,
      stderr: failed ? "stub omp operation failure\n" : "",
    };
  });
}

/**
 * Answers each `plugin list --json` call with the inventory of the store that
 * the child environment selects, as omp does: `OMP_PROFILE`, else
 * `PI_PROFILE`, else the default store `""`. A store without an entry answers
 * an empty inventory. `profiles` gets the `OMP_PROFILE` of each child.
 */
function respondByProfile(
  stores: Readonly<Record<string, string>>,
  profiles: Array<string | undefined>,
): void {
  mocks.processRun.mockImplementation(
    async (_cmd: string, args: ReadonlyArray<string>, options?: { env?: NodeJS.ProcessEnv }) => {
      // A child without `env` inherits the environment of this process.
      const env = options?.env ?? process.env;
      profiles.push(env["OMP_PROFILE"]);
      const store = env["OMP_PROFILE"] ?? env["PI_PROFILE"] ?? "";
      const list = args[0] === "plugin" && args[1] === "list";
      const stdout = list ? (stores[store] ?? INVENTORY_EMPTY) : "";
      return { error: undefined, exitCode: 0, stdout, stderr: "" };
    },
  );
}

/** The summary line of the plugin count that `ompSummary` prints for `state`. */
function countLine(ctx: Ctx, state: OmpState, output: Array<string>): Array<string> {
  Effect.runSync(ompSummary(ctx, state));
  return messageLines(output, "omp plugins:");
}

/** The text of the plugin summary line, from its message start to the line end. */
function pluginSummary(output: ReadonlyArray<string>): string | undefined {
  const line = output
    .join("")
    .split("\n")
    .find((candidate) => candidate.includes("omp plugins synced"));
  return line?.slice(line.indexOf("omp plugins synced"));
}

/** Each line that contains `start`, from `start` to the line end. */
function messageLines(output: ReadonlyArray<string>, start: string): Array<string> {
  return output
    .join("")
    .split("\n")
    .filter((line) => line.includes(start))
    .map((line) => line.slice(line.indexOf(start)));
}

describe("omp plugin inventory", () => {
  beforeEach(() => {
    mocks.payloadText.mockReset().mockImplementation((path) => {
      if (path === "SoT/.omp/AGENTS.md") return "# omp\n";
      if (path === "SoT/.omp/mcp.json") return "{}\n";
      if (path === "SoT/.omp/models.yml") return "providers: {}\n";
      if (path === "SoT/.omp/config.yml") return "theme: dark\n";
      if (path === "SoT/toolchain.json") return '{"tools":{}}';
      throw new Error(`Unexpected payload: ${path}`);
    });
    mocks.processRun.mockReset();
    for (const key of OMP_PATH_ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    for (const [key, value] of ORIGINAL_OMP_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("warns when the inventory cannot be read and still links the kit plugin", async () => {
    const root = makeRoot();
    respondWithInventory("not json");
    const output: Array<string> = [];
    const ctx = makeCtx(root, { output });

    await syncOmpPlugins(ctx);

    expect(ompCommands()).toEqual(["plugin list --json", kitLink(root)]);
    expect(messageLines(output, "omp plugin inventory")).toEqual([INVENTORY_UNAVAILABLE]);
    expect(ctx.failures).toEqual([]);
  });

  it("counts no plugin when the kit plugin link fails", async () => {
    const root = makeRoot();
    respondWithInventory(INVENTORY_EMPTY, kitLink(root));
    const ctx = makeCtx(root);

    const state = await syncOmp(ctx);

    expect(ompCommands()).toEqual(["plugin list --json", kitLink(root)]);
    expect(state.pluginsInstalled).toBe(0);
    expect(ctx.failures).toEqual([
      `omp plugin operation failed for docks-kit-omp: stub omp operation failure; run manually: omp ${kitLink(root)}`,
    ]);
  });

  it("records a refused kit plugin link as a failure, and only warns for a refused inventory", async () => {
    const root = makeRoot();
    const refusal = 'argument "a%b" contains a percent sign (%)';
    const output: Array<string> = [];
    mocks.processRun.mockImplementation(async (_cmd: string, args: ReadonlyArray<string>) =>
      args[1] === "list"
        ? { exitCode: 0, stdout: INVENTORY_EMPTY, stderr: "" }
        : new HostArgumentRefused({ message: refusal }),
    );
    const ctx = makeCtx(root, { output });

    const state = await syncOmp(ctx);

    expect(state.pluginsInstalled).toBe(0);
    expect(ctx.failures).toEqual([
      `omp plugin operation failed for docks-kit-omp: ${refusal}; run manually: omp ${kitLink(root)}`,
    ]);

    mocks.processRun.mockReset();
    mocks.processRun.mockImplementation(async () => new HostArgumentRefused({ message: refusal }));
    const inventoryOutput: Array<string> = [];
    const inventoryCtx = makeCtx(makeRoot(), { output: inventoryOutput });
    await syncOmp(inventoryCtx);

    expect(inventoryOutput.join("")).toContain("omp plugin inventory unavailable");
    expect(inventoryCtx.failures).toEqual([
      `omp plugin operation failed for docks-kit-omp: ${refusal}; run manually: omp ${kitLink(inventoryCtx.home)}`,
    ]);
  });

  it("keeps a versionless npm row: a kit plugin link without a version needs no new link", async () => {
    const root = makeRoot();
    const kitDir = join(root, ".docks-kit", "omp-plugin");
    mkdirSync(kitDir, { recursive: true });
    respondWithInventory(
      JSON.stringify({ npm: [{ name: "docks-kit-omp", path: kitDir }], marketplace: [] }),
    );
    const output: Array<string> = [];

    const installed = await syncOmpPlugins(makeCtx(root, { output }));

    expect(ompCommands()).toEqual(["plugin list --json"]);
    expect(installed).toBe(1);
    expect(pluginSummary(output)).toBeUndefined();
  });

  it("reads only the inventory and changes no plugin when git is unavailable", async () => {
    const root = makeRoot();
    // The kit plugin link would run with git.
    respondWithInventory(INVENTORY_EMPTY);
    const output: Array<string> = [];
    const ctx = makeCtx(root, { missingTool: "git", output });

    const state = await syncOmp(ctx);

    expect(readFileSync(join(root, ".omp", "agent", "config.yml"), "utf8")).toBe("theme: dark\n");
    expect(ompCommands()).toEqual(["plugin list --json"]);
    expect(messageLines(output, "git not installed")).toHaveLength(1);
    expect(state.pluginsInstalled).toBe(0);
    expect(countLine(ctx, state, output)).toEqual(["omp plugins: 0 installed"]);
    expect(ctx.failures).toEqual([]);
  });

  it.each([
    ["a failed read", "plugin list --json"],
    ["a malformed inventory", undefined],
  ])(
    "warns about %s of the inventory without git, counts no plugin, and changes no plugin",
    async (_name, failingCommand) => {
      const root = makeRoot();
      respondWithInventory("not json", failingCommand);
      const output: Array<string> = [];
      const ctx = makeCtx(root, { missingTool: "git", output });

      const state = await syncOmp(ctx);

      expect(ompCommands()).toEqual(["plugin list --json"]);
      expect(messageLines(output, "git not installed")).toHaveLength(1);
      expect(messageLines(output, "omp plugin inventory")).toEqual([INVENTORY_UNAVAILABLE_NO_GIT]);
      expect(state.pluginsInstalled).toBeUndefined();
      expect(countLine(ctx, state, output)).toEqual([
        "omp plugins: unknown (plugin inventory unavailable)",
      ]);
      expect(ctx.failures).toEqual([]);
    },
  );

  it("counts the kit plugin that the inventory lists when git is unavailable", async () => {
    const root = makeRoot();
    respondWithInventory(inventory(root));
    const output: Array<string> = [];
    const ctx = makeCtx(root, { missingTool: "git", output });

    const state = await syncOmp(ctx);

    expect(ompCommands()).toEqual(["plugin list --json"]);
    expect(state.pluginsInstalled).toBe(1);
    expect(countLine(ctx, state, output)).toEqual(["omp plugins: 1 installed"]);
    expect(ctx.failures).toEqual([]);
  });

  it("previews no omp command in a dry run when omp is unavailable", async () => {
    const root = makeRoot();
    const output: Array<string> = [];

    await syncOmp(makeCtx(root, { missingTool: "omp", dryRun: true, output }));

    const lines = output.join("").split("\n");
    expect(lines.filter((line) => line.startsWith("[dry-run] omp "))).toEqual([]);
    expect(lines.filter((line) => line.includes("omp not installed"))).toHaveLength(1);
    expect(ompCommands()).toEqual([]);
  });

  it.each([
    ["the default profile", undefined, [".pi", "agent", "intercom"]],
    ["a named profile", "work", [".omp", "profiles", "work", "agent", "intercom"]],
  ])(
    "leaves the pi-intercom state folder of %s unchanged and writes no pi-intercom configuration",
    async (_name, profile, folder) => {
      const root = makeRoot();
      if (profile !== undefined) process.env["OMP_PROFILE"] = profile;
      const state = join(root, ...folder);
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "config.json"), '{\r\n  "user": true\r\n}\r\n');
      writeFileSync(join(state, "marker"), "kept\n");
      respondWithInventory(inventory(root));

      await syncOmp(makeCtx(root));

      expect(readdirSync(state).sort()).toEqual(["config.json", "marker"]);
      expect(readFileSync(join(state, "config.json"), "utf8")).toBe('{\r\n  "user": true\r\n}\r\n');
      expect(readFileSync(join(state, "marker"), "utf8")).toBe("kept\n");
      const other = profile === undefined ? [".omp", "agent", "intercom"] : [".pi"];
      expect(existsSync(join(root, ...other))).toBe(false);
    },
  );

  it("keeps only the id in the summary when the inventory cannot be read", async () => {
    respondWithInventory("not json");
    const root = makeRoot();
    const output: Array<string> = [];
    const state = await syncOmp(makeCtx(root, { output }));

    expect(state.pluginsInstalled).toBe(1);
    expect(pluginSummary(output)).toBe("omp plugins synced: docks-kit-omp linked");
  });

  it.each([
    ["a folder elsewhere", (root: string): string => join(root, "old-plugin")],
    [
      "an npm install in the omp plugin store",
      (root: string): string => join(root, ".omp", "plugins", "node_modules", "docks-kit-omp"),
    ],
  ])(
    "uninstalls omp's docks-kit-omp entry before it links the kit plugin when the entry resolves to %s",
    async (_name, entryPath) => {
      const root = makeRoot();
      const elsewhere = entryPath(root);
      mkdirSync(elsewhere, { recursive: true });
      respondWithInventory(
        JSON.stringify({
          npm: [{ name: "docks-kit-omp", version: "0.31.0", path: elsewhere }],
          marketplace: [],
        }),
      );
      const output: Array<string> = [];
      const ctx = makeCtx(root, { output });
      const state = await syncOmpPlugins(ctx);

      // A link names no version, so no second inventory read runs.
      expect(ompCommands()).toEqual(["plugin list --json", UNINSTALL_KIT, kitLink(root)]);
      expect(state).toBe(1);
      expect(pluginSummary(output)).toBe(
        "omp plugins synced: docks-kit-omp uninstalled, docks-kit-omp linked",
      );
      expect(ctx.failures).toEqual([]);
      expect(ctx.nextStepTriggers.ompRestart).toBe(true);
    },
  );

  it.each([
    [
      "the kit link is current",
      (root: string): string =>
        JSON.stringify({
          npm: [
            {
              name: "docks-kit-omp",
              version: "0.35.0",
              path: join(root, ".docks-kit", "omp-plugin"),
            },
          ],
          marketplace: [],
        }),
    ],
    ["the inventory read gives no inventory", (): string => "not json"],
  ])(
    "uninstalls the npm record of docks-kit-omp in omp's plugin manifest before it links when %s",
    async (_name, inventoryFor) => {
      const root = makeRoot();
      mkdirSync(join(root, ".docks-kit", "omp-plugin"), { recursive: true });
      mkdirSync(join(root, ".omp", "plugins"), { recursive: true });
      writeFileSync(
        join(root, ".omp", "plugins", "package.json"),
        JSON.stringify({
          name: "omp-plugins",
          private: true,
          dependencies: { "docks-kit-omp": "0.34.0" },
        }),
      );
      respondWithInventory(inventoryFor(root));
      const ctx = makeCtx(root);
      await syncOmpPlugins(ctx);

      expect(ompCommands()).toEqual(["plugin list --json", UNINSTALL_KIT, kitLink(root)]);
      expect(ctx.failures).toEqual([]);
    },
  );

  it("records a failed uninstall of omp's docks-kit-omp entry and links nothing, so the next sync tries again", async () => {
    const root = makeRoot();
    const elsewhere = join(root, ".omp", "plugins", "node_modules", "docks-kit-omp");
    mkdirSync(elsewhere, { recursive: true });
    respondWithInventory(
      JSON.stringify({
        npm: [{ name: "docks-kit-omp", version: "0.31.0", path: elsewhere }],
        marketplace: [],
      }),
      UNINSTALL_KIT,
    );
    const output: Array<string> = [];
    const ctx = makeCtx(root, { output });
    const state = await syncOmpPlugins(ctx);

    expect(ompCommands()).toEqual(["plugin list --json", UNINSTALL_KIT]);
    expect(state).toBe(1);
    expect(ctx.failures).toEqual([
      `omp plugin operation failed for docks-kit-omp: stub omp operation failure; run manually: omp ${UNINSTALL_KIT}`,
    ]);
    expect(pluginSummary(output)).toBeUndefined();
  });

  it.each([
    ["a failed inventory read", "not json", "plugin list --json"],
    ["a malformed inventory", "not json", undefined],
    ["an inventory without docks-kit-omp", INVENTORY_EMPTY, undefined],
  ])(
    "only links the kit plugin, with no uninstall, after %s",
    async (_name, answer, failingCommand) => {
      const root = makeRoot();
      respondWithInventory(answer, failingCommand);
      const output: Array<string> = [];
      const ctx = makeCtx(root, { output });
      const state = await syncOmpPlugins(ctx);

      expect(ompCommands()).toEqual(["plugin list --json", kitLink(root)]);
      expect(state).toBe(1);
      expect(pluginSummary(output)).toBe("omp plugins synced: docks-kit-omp linked");
      expect(ctx.failures).toEqual([]);
    },
  );

  it("previews the kit plugin link in a dry run without spawning omp", async () => {
    const root = makeRoot();
    const output: Array<string> = [];

    await syncOmp(makeCtx(root, { dryRun: true, output }));

    const lines = output.join("").split("\n");
    expect(lines).toContain(
      `[dry-run] omp ${kitLink(root)} (unless omp lists the kit plugin as linked there)`,
    );
    expect(ompCommands()).toEqual([]);
  });

  it("previews the uninstall of omp's npm record of docks-kit-omp and an unconditional link in a dry run", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".omp", "plugins"), { recursive: true });
    writeFileSync(
      join(root, ".omp", "plugins", "package.json"),
      JSON.stringify({ name: "omp-plugins", dependencies: { "docks-kit-omp": "0.34.0" } }),
    );
    const output: Array<string> = [];

    await syncOmp(makeCtx(root, { dryRun: true, output }));

    expect(
      output
        .join("")
        .split("\n")
        .filter((line) => line.startsWith("[dry-run] omp ")),
    ).toEqual([`[dry-run] omp ${UNINSTALL_KIT}`, `[dry-run] omp ${kitLink(root)}`]);
    expect(ompCommands()).toEqual([]);
  });

  describe("pi-intercom notice", () => {
    /** The omp plugin store of the default profile under `root`, as the engine names it. */
    function store(root: string): string {
      return `${root}/.omp/plugins`;
    }

    /** Each output line that starts the notice, from `Notice:` to the line end. */
    function notices(output: ReadonlyArray<string>): Array<string> {
      return messageLines(output, "Notice:");
    }

    /** The output text and the omp argv, both free of every pi-intercom change. */
    function expectNoPiIntercomChange(output: ReadonlyArray<string>): void {
      expect(ompCommands().filter((command) => command.includes("pi-intercom"))).toEqual([]);
      expect(output.join("")).not.toMatch(/(uninstall|remove)[^\n]*pi-intercom/);
    }

    it("names the store and the version of a registry install, once, and changes nothing", async () => {
      const root = makeRoot();
      const row = {
        name: "pi-intercom",
        version: "0.19.0",
        path: `${store(root)}/node_modules/pi-intercom`,
      };
      respondWithInventory(inventory(root, [row]));
      const output: Array<string> = [];
      const ctx = makeCtx(root, { output });

      const installed = await syncOmpPlugins(ctx);

      expect(ompCommands()).toEqual(["plugin list --json"]);
      expect(notices(output)).toEqual([expectedNotice(store(root), "version 0.19.0")]);
      // Informational: no warning tag, no failure, no restart advice.
      expect(output.join("")).not.toMatch(/\[warn\][^\n]*Notice:/);
      expect(ctx.failures).toEqual([]);
      expect(ctx.nextStepTriggers.ompRestart).toBe(false);
      expect(installed).toBe(1);
      expectNoPiIntercomChange(output);
    });

    it("names a link without a version as unknown version", async () => {
      const root = makeRoot();
      respondWithInventory(
        inventory(root, [{ name: "pi-intercom", path: "/opt/src/pi-intercom" }]),
      );
      const output: Array<string> = [];

      await syncOmpPlugins(makeCtx(root, { output }));

      expect(ompCommands()).toEqual(["plugin list --json"]);
      expect(notices(output)).toEqual([expectedNotice(store(root), "unknown version")]);
      expectNoPiIntercomChange(output);
    });

    it.each([
      ["an escape sequence", "0.19.0\u001b[31m"],
      ["a line break", "0.19.0\nrun: omp uninstall pi-intercom"],
      ["65 characters", "1".repeat(65)],
      ["an empty string", ""],
      ["a space", "0.19.0 beta"],
      ["a number", 19],
    ])("names a version with %s as unknown version", async (_name, version) => {
      const root = makeRoot();
      respondWithInventory(inventory(root, [{ name: "pi-intercom", version }]));
      const output: Array<string> = [];

      await syncOmpPlugins(makeCtx(root, { output }));

      expect(notices(output)).toEqual([expectedNotice(store(root), "unknown version")]);
      expectNoPiIntercomChange(output);
    });

    it("keeps a version of 64 characters from the allowed set", async () => {
      const root = makeRoot();
      const version = `1.0.0-rc.1+build.${"a".repeat(47)}`;
      expect(version).toHaveLength(64);
      respondWithInventory(inventory(root, [{ name: "pi-intercom", version }]));
      const output: Array<string> = [];

      await syncOmpPlugins(makeCtx(root, { output }));

      expect(notices(output)).toEqual([expectedNotice(store(root), `version ${version}`)]);
    });

    it("renders the store path as one line of terminal-safe text", () => {
      const notice = piIntercomNotice(
        "/home/u\u001b]0;title\u0007/.omp\r\n/plug\u2028ins",
        "0.19.0",
      );

      expect(notice).toBe(expectedNotice("/home/u]0;title/.omp/plugins", "version 0.19.0"));
      expect(notice).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
    });

    it("reads the inventory of a named omp profile in an omp child with that profile", async () => {
      const root = makeRoot();
      process.env["OMP_PROFILE"] = "work";
      // Distinct stores: a child without the profile reads the default store.
      const profiles: Array<string | undefined> = [];
      respondByProfile(
        {
          "": inventory(root, [{ name: "pi-intercom", version: "0.18.0" }]),
          work: inventory(root, [{ name: "pi-intercom", version: "0.19.0" }]),
        },
        profiles,
      );
      const output: Array<string> = [];

      await syncOmpPlugins(makeCtx(root, { output }));

      expect(ompCommands()).toEqual(["plugin list --json"]);
      expect(profiles).toEqual(["work"]);
      expect(notices(output)).toEqual([
        expectedNotice(`${root}/.omp/profiles/work/plugins`, "version 0.19.0"),
      ]);
      expectNoPiIntercomChange(output);
    });

    it("prints the notice without git, reads only the inventory, and changes no plugin", async () => {
      const root = makeRoot();
      respondWithInventory(
        JSON.stringify({ npm: [{ name: "pi-intercom", version: "0.19.0" }], marketplace: [] }),
      );
      const output: Array<string> = [];
      const ctx = makeCtx(root, { missingTool: "git", output });

      const installed = await syncOmpPlugins(ctx);

      expect(ompCommands()).toEqual(["plugin list --json"]);
      expect(notices(output)).toEqual([expectedNotice(store(root), "version 0.19.0")]);
      expect(messageLines(output, "git not installed")).toHaveLength(1);
      expect(installed).toBe(0);
      expect(ctx.failures).toEqual([]);
      expectNoPiIntercomChange(output);
    });

    it("spawns nothing and prints no notice in a dry run", async () => {
      const root = makeRoot();
      respondWithInventory(inventory(root, [{ name: "pi-intercom", version: "0.19.0" }]));
      const output: Array<string> = [];

      await syncOmp(makeCtx(root, { dryRun: true, output }));

      expect(ompCommands()).toEqual([]);
      expect(notices(output)).toEqual([]);
      expect(output.join("")).not.toContain("pi-intercom");
    });

    it("reads no inventory and prints no notice when omp is unavailable", async () => {
      const root = makeRoot();
      respondWithInventory(inventory(root, [{ name: "pi-intercom", version: "0.19.0" }]));
      const output: Array<string> = [];

      const state = await syncOmp(makeCtx(root, { missingTool: "omp", output }));

      expect(ompCommands()).toEqual([]);
      expect(notices(output)).toEqual([]);
      expect(messageLines(output, "omp not installed")).toHaveLength(1);
      expect(state.pluginsInstalled).toBeUndefined();
    });

    it("prints no notice when the inventory lists no pi-intercom", async () => {
      const root = makeRoot();
      respondWithInventory(inventory(root));
      const output: Array<string> = [];

      await syncOmpPlugins(makeCtx(root, { output }));

      expect(notices(output)).toEqual([]);
    });
  });
});
