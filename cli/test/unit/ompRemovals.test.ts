import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isMap, parse, parseDocument } from "yaml";

const mocks = vi.hoisted(() => ({
  payloadText: vi.fn<(path: string) => string>(),
  processRun: vi.fn(),
}));

vi.mock("../../src/payload", () => ({
  payloadText: mocks.payloadText,
  payloadDisplayPath: (path: string) => `embedded:${path}`,
  // ompSync also writes the kit plugin files; these cases need none of them.
  payloadPaths: () => [],
}));
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Result } from "effect";
import { EngineContext } from "../../src/engine/engineCtx";
import {
  OMP_RETIRED_VALUES,
  RETIREMENT_MINORS,
  pruneOmpConfig,
  type OmpRetiredValue,
} from "../../src/omp/ompRemovals";
import { ompSync, ompWriteFolders } from "../../src/omp/ompSync";
import { prepareConfig } from "../../src/omp/ompYaml";
import { deployYaml, prepareOmpConfig } from "../../src/omp/ompFileDeploy";
import { DEPENDENCIES } from "../../src/toolchain/deps";
import { HostProcess } from "../../src/runtime/exec";
import { p } from "../../src/runtime/pathJoin";
import type { Ctx } from "../../src/engine/native";
import { makeLogger } from "../../src/runtime/logger";
import { makePlatform, type EngineServices } from "../../src/engine/services";
import { kitHome } from "../../src/kitHome";
import { OMP_PATH_ENV_KEYS } from "../../src/omp/ompPaths";
import { KIT_VERSION } from "../../src/kitVersion";

const roots: Array<string> = [];
const KIT_HOME = await Effect.runPromise(kitHome().pipe(Effect.provide(BunServices.layer)));

/** A process service that answers each child with `mocks.processRun`. */
const recordingProcess = Layer.succeed(
  HostProcess,
  HostProcess.of({
    run: (command, args, options) => Effect.promise(() => mocks.processRun(command, args, options)),
  }),
);

function testCtx(root: string, dryRun = false, stdout: Array<string> = [], bun = "bun"): Ctx {
  const home = p(root, "home");
  const services: EngineServices = {
    logger: makeLogger({
      stderr: () => {},
      progress: () => {},
      stdout: (chunk) => stdout.push(chunk),
    }),
    platform: makePlatform("linux"),
    deps: {
      spec: (id) => DEPENDENCIES[id],
      probe: (id) => Effect.succeed(id === "curl" ? { state: "present" } : { state: "missing" }),
      version: () => Effect.succeed(""),
      path: (id) => Effect.succeed(id === "bun" ? bun : ""),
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

function deployConfig(content: string): { file: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "omp-removals-"));
  roots.push(root);
  const dir = join(root, "home", ".omp", "agent");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "config.yml");
  writeFileSync(file, content);
  return { file, root };
}

/**
 * Runs ompSync with home at `root` and the omp env keys cleared; resolves
 * with the stdout chunks of the run. PI_CODING_AGENT_DIR relocates the whole
 * agent directory, so an ambient value would send these writes outside the
 * temporary root.
 */
async function runOmpSync(
  root: string,
  dryRun = false,
  stdout: Array<string> = [],
  bun = "bun",
  fsLayer: Layer.Layer<FileSystem.FileSystem> = BunServices.layer,
): Promise<Array<string>> {
  const restore: Record<string, string | undefined> = {};
  for (const key of OMP_PATH_ENV_KEYS) {
    restore[key] = process.env[key];
    delete process.env[key];
  }
  mocks.payloadText.mockImplementation((path) => {
    if (path === "SoT/toolchain.json") return readFileSync(join(KIT_HOME, path), "utf8");
    if (path === "SoT/.omp/config.yml") return "startup:\n  quiet: true\n";
    if (path === "SoT/.omp/models.yml") return "providers: {}\n";
    if (path === "SoT/.omp/AGENTS.md") return "# omp\n";
    return "{}\n";
  });
  if (bun === "")
    mocks.processRun.mockImplementation((command: string) => {
      throw new Error(`Unexpected child before config validation: ${command}`);
    });
  else
    mocks.processRun.mockResolvedValue({
      error: undefined,
      exitCode: 0,
      stdout: "",
      stderr: "",
    });

  try {
    const ctx = { ...testCtx(root, dryRun, stdout, bun), home: root };
    await Effect.runPromise(
      Effect.flatMap(ompWriteFolders(), ompSync).pipe(
        Effect.provideService(EngineContext, ctx),
        Effect.provide(Layer.mergeAll(BunServices.layer, fsLayer, recordingProcess)),
      ),
    );
    return stdout;
  } finally {
    for (const [key, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function prune(source: string) {
  const doc = parseDocument(source);
  if (!isMap(doc.contents)) throw new Error("Expected a config mapping");
  const pruned = pruneOmpConfig(doc.contents);
  return { doc, count: pruned.length };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("retired omp config keys", () => {
  it("prunes a key whose deployed value still matches the value the kit shipped", () => {
    const { doc, count } = prune(
      "modelRoles:\n  switch_fable: anthropic/claude-fable-5:high\nuserOnly: 1\n",
    );

    expect(count).toBe(1);
    expect(doc.toJS()).toEqual({ userOnly: 1 });
  });

  it("keeps a retired key the user changed away from the shipped value", () => {
    const { doc, count } = prune("modelRoles:\n  switch_fable: openai-codex/gpt-6.2-astra:high\n");

    expect(count).toBe(0);
    expect(doc.toJS()).toEqual({
      modelRoles: { switch_fable: "openai-codex/gpt-6.2-astra:high" },
    });
  });

  // omp 19.4 defaults task.maxRecursionDepth to 1, so a deployed 2 allows nested delegation.
  it("keeps a deployed task.maxRecursionDepth: 2", () => {
    const { doc, count } = prune("task:\n  maxRecursionDepth: 2\n");

    expect(count).toBe(0);
    expect(doc.toJS()).toEqual({ task: { maxRecursionDepth: 2 } });
  });

  it("prunes a deployed display.showTokenUsage of true and keeps a false that the user chose", () => {
    const sot = readFileSync(join(KIT_HOME, "SoT", ".omp", "config.yml"), "utf8");
    const release = readFileSync(
      join(
        KIT_HOME,
        "cli",
        "test",
        "fixtures",
        "home-release-0.40.0",
        ".omp",
        "agent",
        "config.yml",
      ),
      "utf8",
    );
    const upgraded = Result.getOrThrow(prepareConfig(sot, release));
    expect(upgraded.pruned).toEqual(["display.showTokenUsage"]);
    const toPatterns = (raw: unknown): Array<{ match: string; approval: string }> => {
      if (typeof raw !== "object" || raw === null || !("bash" in raw)) {
        throw new Error("Expected bash config");
      }
      const { bash } = raw;
      if (typeof bash !== "object" || bash === null || !("patterns" in bash)) {
        throw new Error("Expected bash.patterns");
      }
      const { patterns } = bash;
      if (!Array.isArray(patterns)) throw new Error("Expected array bash.patterns");
      return patterns.map((entry: unknown) => {
        if (
          typeof entry !== "object" ||
          entry === null ||
          !("match" in entry) ||
          !("approval" in entry) ||
          typeof entry.match !== "string" ||
          typeof entry.approval !== "string"
        ) {
          throw new Error("Malformed bash pattern entry");
        }
        return { match: entry.match, approval: entry.approval };
      });
    };
    const parsedUpgraded: unknown = parse(upgraded.text);
    const parsedSot: unknown = parse(sot);
    if (
      typeof parsedUpgraded !== "object" ||
      parsedUpgraded === null ||
      typeof parsedSot !== "object" ||
      parsedSot === null
    ) {
      throw new Error("Expected config mappings");
    }
    const sotPatterns = toPatterns(parsedSot);
    const preservedFromRelease = toPatterns(parse(release)).filter(
      (rule) =>
        !sotPatterns.some((kit) => kit.match === rule.match && kit.approval === rule.approval),
    );
    expect(parsedUpgraded).toEqual({
      ...parsedSot,
      bash: {
        patterns: [
          ...sotPatterns.filter((rule) => rule.approval === "deny"),
          ...preservedFromRelease,
          ...sotPatterns.filter((rule) => rule.approval === "allow"),
        ],
      },
    });

    const chosen = Result.getOrThrow(prepareConfig(sot, "display:\n  showTokenUsage: false\n"));
    expect(chosen.pruned).toEqual([]);
    expect(parse(chosen.text)).toMatchObject({ display: { showTokenUsage: false } });
  });

  it("removes a mapping emptied by pruning and keeps one that still holds a key", () => {
    const { doc, count } = prune(
      [
        "modelTags:",
        "  switch_fable:",
        "    name: Fable switch default",
        "    hidden: true",
        "retry:",
        "  fallbackChains:",
        "    switch_fable: []",
        "    default:",
        "      - anthropic/claude-opus-5-5:high",
        "",
      ].join("\n"),
    );

    expect(count).toBe(3);
    expect(doc.toJS()).toEqual({
      retry: { fallbackChains: { default: ["anthropic/claude-opus-5-5:high"] } },
    });
  });

  const switchFableConfig = (role: string | undefined, tagName: string): string =>
    [
      "modelRoles:",
      "  default: anthropic/claude-opus-5-5:high",
      ...(role === undefined ? [] : [`  switch_fable: ${role}`]),
      "modelTags:",
      "  switch_fable:",
      `    name: ${tagName}`,
      "    hidden: true",
      "retry:",
      "  fallbackChains:",
      "    switch_fable: []",
      "",
    ].join("\n");

  it.each([
    "anthropic/claude-fable-5:high",
    "anthropic/claude-fable-5-1:medium",
    "anthropic/claude-fable-5-2:medium",
  ])("prunes the switch_fable role at the shipped model %s with its tag and chain", (role) => {
    const { doc, count } = prune(switchFableConfig(role, "Fable switch default"));

    expect(count).toBe(4);
    expect(doc.toJS()).toEqual({
      modelRoles: { default: "anthropic/claude-opus-5-5:high" },
    });
  });

  it("keeps the whole switch_fable role when the user chose its model", () => {
    const source = switchFableConfig("openai-codex/gpt-6.2-sol:high", "Fable switch default");
    const { doc, count } = prune(source);

    expect(count).toBe(0);
    expect(doc.toString()).toBe(source);

    const sot = readFileSync(join(KIT_HOME, "SoT", ".omp", "config.yml"), "utf8");
    const chosen = Result.getOrThrow(prepareConfig(sot, source));
    expect(parse(chosen.text)).toMatchObject({
      modelRoles: { switch_fable: "openai-codex/gpt-6.2-sol:high" },
      modelTags: { switch_fable: { name: "Fable switch default", hidden: true } },
      retry: { fallbackChains: { switch_fable: [] } },
    });
  });

  it("prunes the shipped switch_fable tag and chain when the role has no model", () => {
    const { doc, count } = prune(switchFableConfig(undefined, "Fable switch default"));

    expect(count).toBe(3);
    expect(doc.toJS()).toEqual({
      modelRoles: { default: "anthropic/claude-opus-5-5:high" },
    });
  });

  it("keeps a switch_fable tag name that the user chose and prunes the shipped rest", () => {
    const { doc, count } = prune(
      switchFableConfig("anthropic/claude-fable-5-2:medium", "My Fable"),
    );

    expect(count).toBe(3);
    expect(doc.toJS()).toEqual({
      modelRoles: { default: "anthropic/claude-opus-5-5:high" },
      modelTags: { switch_fable: { name: "My Fable" } },
    });
  });

  it("keeps switch_fable settings and a non-empty chain that the user changed", () => {
    const source = [
      "modelTags:",
      "  switch_fable:",
      "    name: My Fable",
      "    hidden: false",
      "retry:",
      "  fallbackChains:",
      "    switch_fable:",
      "      - anthropic/claude-opus-5-5:medium",
      "",
    ].join("\n");
    const { doc, count } = prune(source);

    expect(count).toBe(0);
    expect(doc.toString()).toBe(source);
  });

  // A comment separated by a blank line belongs to the document and must
  // survive. A comment written directly above a key belongs to that key, so it
  // is correct for it to leave with the key rather than be orphaned onto the
  // next one.
  it("keeps document and neighbour comments while a pruned key takes its own", () => {
    const { doc, count } = prune(
      "# kit-owned omp configuration\n\nmodelRoles:\n  default: anthropic/claude-opus-5\n\n  # roles below\n\n  # no longer set by the kit\n  switch_fable: anthropic/claude-fable-5:high\n  plan: anthropic/claude-opus-5\n",
    );

    expect(count).toBe(1);
    const after = doc.toString();
    expect(after).toContain("# kit-owned omp configuration");
    expect(after.indexOf("# roles below")).toBeGreaterThan(
      after.indexOf("default: anthropic/claude-opus-5"),
    );
    expect(after.indexOf("# roles below")).toBeLessThan(
      after.indexOf("plan: anthropic/claude-opus-5"),
    );
    expect(after).not.toContain("switch_fable");
    expect(after).not.toContain("# no longer set by the kit");
  });

  it("lists both retired paths in preview and leaves the file byte-identical", async () => {
    const source =
      "modelRoles:\n  switch_fable: anthropic/claude-fable-5:high\nretry:\n  fallbackChains:\n    switch_fable: []\n";
    const { file, root } = deployConfig(source);

    const stdout = await runOmpSync(join(root, "home"), true);
    expect(stdout.join("")).toContain(
      "config.yml: modelRoles.switch_fable, retry.fallbackChains.switch_fable\n",
    );
    expect(existsSync(`${file}.bak`)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(source);
  });

  it("rejects an unparseable config before deployment", async () => {
    const source =
      "modelRoles:\n  switch_fable: anthropic/claude-fable-5:high\n  : : broken\n   - [\n";
    const { file, root } = deployConfig(source);

    await expect(runOmpSync(join(root, "home"))).rejects.toMatchObject({
      _tag: "OmpYamlInvalid",
      message: expect.stringContaining("Invalid deployed omp config.yml YAML"),
    });
    expect(existsSync(`${file}.bak`)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(source);
  });

  // A trailing comment belongs to the mapping that holds it, not to the
  // document. Hoisting it to the document instead would drag a nested section
  // header to the top of the file.
  it("keeps a carried header inside the mapping it came from", () => {
    const { doc, count } = prune(
      "modelRoles:\n  default: anthropic/claude-opus-5\n\n  # roles section header\n\n  # about switch_fable\n  switch_fable: anthropic/claude-fable-5:high\nuserOnly: 1\n",
    );

    expect(count).toBe(1);
    const after = doc.toString();
    const header = after.indexOf("# roles section header");
    expect(header).toBeGreaterThan(after.indexOf("default: anthropic/claude-opus-5"));
    expect(header).toBeLessThan(after.indexOf("userOnly: 1"));
    expect(after).not.toContain("switch_fable");
  });

  it.each([
    ["in preview before reporting a merge", true],
    ["before touching the config, backup or other payloads", false],
  ] as const)("rejects an orphaned alias %s", async (_case, dryRun) => {
    const source =
      "modelRoles:\n  switch_fable: &fable anthropic/claude-fable-5:high\nlabel: *fable\n";
    const { file, root } = deployConfig(source);
    const home = join(root, "home");
    const backup = `${file}.bak`;
    writeFileSync(backup, "prior: backup\n");
    const stdout: Array<string> = [];

    const agent = join(home, ".omp", "agent");
    if (process.platform !== "win32") chmodSync(agent, 0o750);
    await expect(runOmpSync(home, dryRun, stdout, "")).rejects.toMatchObject({
      _tag: "OmpYamlInvalid",
      message: "Unresolved alias (the anchor must be set before the alias): fable",
    });
    expect(stdout.join("")).not.toMatch(/\[dry-run\] (?:merge|prune|cp|install Bun) /);
    if (process.platform !== "win32") expect(statSync(agent).mode & 0o777).toBe(0o750);
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(readFileSync(backup, "utf8")).toBe("prior: backup\n");
    for (const name of ["AGENTS.md", "mcp.json", "models.yml"]) {
      expect(existsSync(join(agent, name))).toBe(false);
    }
    expect(existsSync(join(home, ".docks-kit"))).toBe(false);
  });

  it.each([
    ["preview", true],
    ["apply", false],
  ] as const)("refuses to redirect a surviving alias during %s", async (_case, dryRun) => {
    const source =
      "modelRoles: { custom: &x local, switch_fable: &x anthropic/claude-fable-5:high, selected: *x }\n";
    const { file, root } = deployConfig(source);
    writeFileSync(`${file}.bak`, "prior: backup\n");
    await expect(runOmpSync(join(root, "home"), dryRun)).rejects.toMatchObject({
      _tag: "OmpYamlInvalid",
      message: expect.stringContaining("*x"),
    });
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(readFileSync(`${file}.bak`, "utf8")).toBe("prior: backup\n");
  });

  it.each([
    ["a managed value", "managed: kit\n", "other: &x old\nmanaged: &x chosen\nref: [*x]\n"],
    [
      "a wildcard rule",
      "retry: {}\n",
      "retry:\n  fallbackChains:\n    user: &x [a]\n    'vendor/*': &x [b]\n    selected: *x\n",
    ],
    ["a new sibling", "managed: &x kit\noptions: {}\nref: *x\n", "options: { item: &x user }\n"],
    ["an empty parent", "{}\n", "first: &x {}\ndisplay: &x { showTokenUsage: true }\nref: *x\n"],
  ])("refuses alias rebinding after changing %s", (_case, sot, deployed) => {
    expect(prepareConfig(sot, deployed)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "OmpYamlInvalid", message: expect.stringContaining("*x") },
    });
  });

  it("preserves aliases that still point to the same anchors after pruning", () => {
    const deployed =
      "user: &x local\nfirst: *x\ndisplay: { showTokenUsage: &x true }\nnext: &x [one, two]\nlast: *x\n";
    const config = Result.getOrThrow(prepareConfig("{}\n", deployed));
    expect(parse(config.text)).toEqual({
      user: "local",
      first: "local",
      next: ["one", "two"],
      last: ["one", "two"],
    });
  });

  it("keeps a normalized tagged value and the original backup on the next sync", async () => {
    const source = "display: { showTokenUsage: true }\nuserOnly: !!float 1.\n";
    const { file, root } = deployConfig(source);
    const home = join(root, "home");

    await runOmpSync(home);
    const first = readFileSync(file, "utf8");
    expect(first).not.toContain("showTokenUsage");
    expect(first).toContain("userOnly: !!float");
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(source);

    await runOmpSync(home);
    expect(readFileSync(file, "utf8")).toBe(first);
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(source);
  });

  it("runs as part of ompSync, after the additive config merge", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-removals-sync-"));
    roots.push(root);
    const agentDir = join(root, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    const file = join(agentDir, "config.yml");
    writeFileSync(file, "modelRoles:\n  switch_fable: anthropic/claude-fable-5:high\n");

    await runOmpSync(root);

    expect(parse(readFileSync(file, "utf8"))).toEqual({ startup: { quiet: true } });
  });

  it("merges a symlinked config.yml into the link target and keeps the link", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-removals-link-"));
    roots.push(root);
    const dotfiles = join(root, "dotfiles");
    mkdirSync(dotfiles);
    const linkTarget = join(dotfiles, "config.yml");
    writeFileSync(linkTarget, "userOnly: 1\n");
    const agentDir = join(root, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    const file = join(agentDir, "config.yml");
    symlinkSync(linkTarget, file);

    await runOmpSync(root);

    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(parse(readFileSync(linkTarget, "utf8"))).toEqual({
      userOnly: 1,
      startup: { quiet: true },
    });
  });

  describe("a symlinked config.yml whose target is missing", () => {
    /** A config.yml link in the agent folder of `root` to a missing file; returns both paths. */
    const danglingConfig = (root: string) => {
      mkdirSync(join(root, "dotfiles"));
      const linkTarget = join(root, "dotfiles", "config.yml");
      const agentDir = join(root, ".omp", "agent");
      mkdirSync(agentDir, { recursive: true });
      const file = join(agentDir, "config.yml");
      symlinkSync(linkTarget, file);
      return { file, linkTarget };
    };

    it("previews the installation in a dry run", async () => {
      const root = mkdtempSync(join(tmpdir(), "omp-removals-dangling-"));
      roots.push(root);
      const { file, linkTarget } = danglingConfig(root);

      const stdout = await runOmpSync(root, true);

      // The engine appends `/.omp/agent/config.yml` to the home with `/` (`exec.ts p`), also on Windows.
      expect(stdout.join("")).toContain(
        `[dry-run] cp embedded:SoT/.omp/config.yml -> ${root}/.omp/agent/config.yml\n`,
      );
      expect(existsSync(linkTarget)).toBe(false);
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
    });

    it("installs the SoT file at the link target in a writing sync and keeps the link", async () => {
      const root = mkdtempSync(join(tmpdir(), "omp-removals-dangling-"));
      roots.push(root);
      const { file, linkTarget } = danglingConfig(root);

      await runOmpSync(root);

      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readFileSync(linkTarget, "utf8")).toBe("startup:\n  quiet: true\n");
      expect(existsSync(`${file}.bak`)).toBe(false);
    });
  });

  async function applyConfig(root: string, file: string, managed: string) {
    const stderr: Array<string> = [];
    const base = testCtx(root);
    const logger = makeLogger({ stderr: (chunk) => stderr.push(chunk) });
    const ctx: Ctx = { ...base, services: { ...base.services, logger } };
    mocks.payloadText.mockReturnValue(managed);
    const sync = Effect.flatMap(prepareOmpConfig(file), (config) => deployYaml(ctx, config));
    await Effect.runPromise(sync.pipe(Effect.provide(BunServices.layer)));

    return { messages: stderr.join(""), restart: ctx.nextStepTriggers.ompRestart };
  }

  it("backs up a pruned config.yml and keeps mode 0600", async () => {
    const source =
      "modelRoles:\n  default: local\n  switch_fable: anthropic/claude-fable-5:high\nuserOnly: 1\n";
    const { file, root } = deployConfig(source);
    chmodSync(file, 0o644);
    const { messages, restart } = await applyConfig(root, file, "modelRoles:\n  default: local\n");

    expect(parse(readFileSync(file, "utf8"))).toEqual({
      modelRoles: { default: "local" },
      userOnly: 1,
    });
    expect(restart).toBe(false);

    expect(readFileSync(`${file}.bak`, "utf8")).toBe(source);
    // Windows has no POSIX permission bits, so only POSIX hosts can check 0600.
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
    }
    expect(messages).toContain("backup at config.yml.bak");
  });

  // A second backup in the same sync would replace the pre-sync bytes with
  // the merged bytes, so the prune must keep the backup of the merge.
  it("keeps the pre-sync backup when the merge and the prune both change config.yml", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-removals-backup-"));
    roots.push(root);
    const agentDir = join(root, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    const file = join(agentDir, "config.yml");
    const source = "modelRoles:\n  switch_fable: anthropic/claude-fable-5:high\nuserOnly: 1\n";
    writeFileSync(file, source);

    await runOmpSync(root);

    expect(parse(readFileSync(file, "utf8"))).toEqual({ userOnly: 1, startup: { quiet: true } });
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(source);
  });

  it("reports a merge before pruning, with one backup note and a restart request", async () => {
    const source = "modelRoles:\n  switch_fable: anthropic/claude-fable-5:high\nuserOnly: 1\n";
    const { file, root } = deployConfig(source);
    const { messages, restart } = await applyConfig(root, file, "startup:\n  quiet: true\n");
    expect(restart).toBe(true);
    expect(messages.split("\n")).toEqual([
      expect.stringContaining("omp config.yml merged (backup at config.yml.bak)"),
      expect.stringContaining("omp config.yml pruned 1 retired entr(ies): modelRoles.switch_fable"),
      "",
    ]);
    expect(messages.match(/backup at/gu)).toHaveLength(1);
  });

  // `FileSystem.readFileString` drops a leading byte order mark; the deploy compares every byte.
  it("rewrites a deployed AGENTS.md that differs from the SoT only by a byte order mark", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-removals-bom-"));
    roots.push(root);
    const agentDir = join(root, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    const file = join(agentDir, "AGENTS.md");
    writeFileSync(file, "\uFEFF# omp\n");

    await runOmpSync(root);

    expect(readFileSync(file, "utf8")).toBe("# omp\n");
    expect(readFileSync(`${file}.bak`, "utf8")).toBe("\uFEFF# omp\n");
  });

  it("retires no key or rule the SoT config still ships", () => {
    const source = readFileSync(join(KIT_HOME, "SoT", ".omp", "config.yml"), "utf8");
    const { doc, count } = prune(source);

    expect(count).toBe(0);
    expect(doc.toJS()).toEqual(parse(source));
  });

  it.each([
    ["in preview", true],
    ["before touching config, AGENTS.md, mcp.json, or plugin files", false],
  ] as const)("rejects invalid models.yml pre-flight %s", async (_case, dryRun) => {
    const root = mkdtempSync(join(tmpdir(), "omp-models-preflight-"));
    roots.push(root);
    const home = join(root, "home");
    const agent = join(home, ".omp", "agent");
    mkdirSync(agent, { recursive: true });
    const configPath = join(agent, "config.yml");
    const modelsPath = join(agent, "models.yml");
    writeFileSync(configPath, "userOnly: 1\n");
    writeFileSync(modelsPath, "[unterminated\n");
    if (process.platform !== "win32") chmodSync(agent, 0o750);
    const stdout: Array<string> = [];

    await expect(runOmpSync(home, dryRun, stdout, "")).rejects.toMatchObject({
      _tag: "OmpYamlInvalid",
      message: expect.stringMatching(/^Invalid deployed omp models\.yml YAML:/),
    });
    expect(stdout.join("")).not.toMatch(/\[dry-run\] (?:merge|prune|cp|install Bun) /);
    if (process.platform !== "win32") expect(statSync(agent).mode & 0o777).toBe(0o750);
    expect(readFileSync(configPath, "utf8")).toBe("userOnly: 1\n");
    expect(existsSync(`${configPath}.bak`)).toBe(false);
    expect(existsSync(join(agent, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(agent, "mcp.json"))).toBe(false);
    expect(existsSync(join(home, ".docks-kit"))).toBe(false);
  });

  it("refuses ompSync and preserves concurrent edits when an existing models.yml changes after preflight", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-models-concurrent-edit-"));
    roots.push(root);
    const home = join(root, "home");
    const agent = join(home, ".omp", "agent");
    mkdirSync(agent, { recursive: true });
    const modelsPath = join(agent, "models.yml");
    const backupPath = `${modelsPath}.bak`;
    const agentsPath = join(agent, "AGENTS.md");
    writeFileSync(modelsPath, "providers:\n  mine:\n    apiKey: old\n");
    writeFileSync(backupPath, "prior: backup\n");

    let mutated = false;
    const mutateAfterPreflight = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          rename: (from, to) =>
            real.rename(from, to).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (!mutated && resolve(to) === resolve(agentsPath)) {
                    mutated = true;
                    writeFileSync(modelsPath, "providers:\n  mine:\n    apiKey: concurrent\n");
                  }
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await expect(runOmpSync(home, false, [], "bun", mutateAfterPreflight)).rejects.toMatchObject({
      _tag: "OmpTargetRefused",
      message: expect.stringContaining("models.yml changed during sync"),
    });
    expect(mutated).toBe(true);
    expect(readFileSync(modelsPath, "utf8")).toBe("providers:\n  mine:\n    apiKey: concurrent\n");
    expect(readFileSync(backupPath, "utf8")).toBe("prior: backup\n");
  });

  it("refuses ompSync and preserves a models.yml created after preflight", async () => {
    const root = mkdtempSync(join(tmpdir(), "omp-models-concurrent-create-"));
    roots.push(root);
    const home = join(root, "home");
    const agent = join(home, ".omp", "agent");
    mkdirSync(agent, { recursive: true });
    const modelsPath = join(agent, "models.yml");
    const agentsPath = join(agent, "AGENTS.md");

    let created = false;
    const createAfterPreflight = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          rename: (from, to) =>
            real.rename(from, to).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (!created && resolve(to) === resolve(agentsPath)) {
                    created = true;
                    writeFileSync(modelsPath, "providers:\n  mine:\n    apiKey: created\n");
                  }
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await expect(runOmpSync(home, false, [], "bun", createAfterPreflight)).rejects.toMatchObject({
      _tag: "OmpTargetRefused",
      message: expect.stringContaining("models.yml changed during sync"),
    });
    expect(created).toBe(true);
    expect(readFileSync(modelsPath, "utf8")).toBe("providers:\n  mine:\n    apiKey: created\n");
    expect(existsSync(`${modelsPath}.bak`)).toBe(false);
  });
});

/** The major and minor parts of `version` as one number, so a major release ends every older retirement. */
function minorOrdinal(version: string): number {
  const parts = /^(\d+)\.(\d+)\./.exec(version);
  if (parts === null) throw new Error(`not a release version: ${version}`);
  return Number(parts[1]) * 1000 + Number(parts[2]);
}

/** Each entry whose retirement ended at `kitVersion`: more than RETIREMENT_MINORS minor releases after its release. */
function endedRetirements(
  entries: ReadonlyArray<OmpRetiredValue>,
  kitVersion: string,
): Array<string> {
  return entries
    .filter((entry) => minorOrdinal(kitVersion) - minorOrdinal(entry.retiredIn) > RETIREMENT_MINORS)
    .map(
      (entry) => `${entry.path} = ${JSON.stringify(entry.value)} (retired in ${entry.retiredIn})`,
    );
}

describe("retirement end rule", () => {
  it(`keeps each retirement for ${RETIREMENT_MINORS} minor releases after its own release`, () => {
    expect(
      endedRetirements(OMP_RETIRED_VALUES, KIT_VERSION),
      `delete this entry from OMP_RETIRED_VALUES in cli/src/omp/ompRemovals.ts, and its key from cli/test/fixtures/omp-config-shipped-keys.json unless SoT/.omp/config.yml ships it: docks-kit ${KIT_VERSION} is more than ${RETIREMENT_MINORS} minor releases past its release`,
    ).toEqual([]);
  });
});
