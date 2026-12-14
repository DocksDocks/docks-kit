import { Effect } from "effect";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { describe, expect, it } from "vitest";

import { prepareArgv, subcommandName } from "../../src/argv";
import { buildSurfaces } from "../../src/argvSurface";
import { COMMANDS } from "../../src/commands/registry";
import { rootCommand } from "../../src/commands/root";

/** The subcommands in registration order, which is also the `--help` order. */
const REGISTERED_SUBCOMMANDS = [
  "sync",
  "update",
  "toolchain",
  "docs",
  "scratch",
  "tidy",
  "plan",
  "agent-docs",
  "skill",
  "tests",
  "telemetry",
] as const;

describe("argument validation", () => {
  it.each([
    [
      "joins a dash-leading repo value for Effect 4",
      ["tidy", "--repo", "-1"],
      ["tidy", "--repo=-1"],
    ],
    [
      "joins multiple dash-leading values during one normalization walk",
      ["tidy", "--repo", "-1", "--log-level", "-2"],
      ["tidy", "--repo=-1", "--log-level=-2"],
    ],
    [
      "joins an unknown dash-leading repo value while preserving later flags",
      ["tidy", "--repo", "--bogus", "--apply"],
      ["tidy", "--repo=--bogus", "--apply"],
    ],
    ["accepts a command-local short alias", ["sync", "-v"], ["sync", "-v"]],
    ["accepts the global version short alias at the root", ["-v"], ["-v"]],
    ["collapses a repeated global help action into one", ["--help", "--help"], ["--help"]],
    [
      "collapses a help alias that repeats the long form",
      ["docs", "--help", "-h"],
      ["docs", "--help"],
    ],
    ["collapses a repeated global wizard action into one", ["--wizard", "--wizard"], ["--wizard"]],
    ["accepts the global version short alias after docs", ["docs", "-v"], ["docs", "-v"]],
    ["accepts a global help flag after a subcommand", ["sync", "--help"], ["sync", "--help"]],
    ["accepts the update no-sync flag", ["update", "--no-sync"], ["update", "--no-sync"]],
    [
      "accepts flag-shaped positionals after the delimiter",
      ["sync", "--", "--bogus"],
      ["sync", "--", "--bogus"],
    ],
    [
      "accepts a global value flag before the subcommand unchanged",
      ["--log-level", "debug", "sync"],
      ["--log-level", "debug", "sync"],
    ],
  ] as const)("%s", (_name, input, args) => {
    expect(prepareArgv(input)).toEqual({ kind: "accept", args });
  });

  it.each([
    [
      "rejects an unknown long sync flag and names its scope",
      ["sync", "--bogus"],
      "--bogus",
      "sync",
    ],
    ["rejects an unknown short sync flag and names its scope", ["sync", "-x"], "-x", "sync"],
    [
      "rejects a long name with a single dash and names its scope",
      ["sync", "-dry-run"],
      "-dry-run",
      "sync",
    ],
    [
      "rejects an undeclared boolean negation and names its scope",
      ["sync", "--no-dry-run"],
      "--no-dry-run",
      "sync",
    ],
    [
      "rejects an unknown negation with an inline value before boolean-value validation",
      ["sync", "--no-dry-run=true"],
      "--no-dry-run=true",
      "sync",
    ],
    [
      "rejects an undeclared tidy negation and names its scope",
      ["tidy", "--no-apply"],
      "--no-apply",
      "tidy",
    ],
    [
      "rejects --agents as unknown outside the sync scope",
      ["docs", "--agents"],
      "--agents",
      "docs",
    ],
    [
      "rejects --agents as unknown now that the agents target is gone",
      ["sync", "--agents"],
      "--agents",
      "sync",
    ],
    [
      "rejects --omp as unknown now that its target rename hint is gone",
      ["sync", "--omp"],
      "--omp",
      "sync",
    ],
    [
      "rejects --remove-plugins as unknown now that its prune rename hint is gone",
      ["sync", "--remove-plugins"],
      "--remove-plugins",
      "sync",
    ],
    [
      "rejects --prune as unknown now that universal skills are gone",
      ["sync", "--prune"],
      "--prune",
      "sync",
    ],
    [
      "rejects --skip-rtk as unknown now that its bubblewrap rename hint is gone",
      ["sync", "--skip-rtk"],
      "--skip-rtk",
      "sync",
    ],
    [
      "rejects --codex as unknown now that the codex target is gone",
      ["sync", "--codex"],
      "--codex",
      "sync",
    ],
    [
      "rejects --claude as unknown now that the claude target is gone",
      ["sync", "--claude"],
      "--claude",
      "sync",
    ],
    [
      "rejects --force as unknown now that its reconcile rename hint is gone",
      ["sync", "--force"],
      "--force",
      "sync",
    ],
  ] as const)("%s", (_name, input, flag, command) => {
    expect(prepareArgv(input)).toEqual({
      kind: "reject",
      message: `unknown flag ${flag} for '${command}'`,
      exitCode: 2,
    });
  });

  it("rejects an unknown root flag without a subcommand scope", () => {
    expect(prepareArgv(["--bogus"])).toEqual({
      kind: "reject",
      message: "unknown flag --bogus",
      exitCode: 2,
    });
  });

  it.each([[["--fast"]], [["--ultrafast"]]] as const)(
    "accepts the root tier flag %j without a subcommand",
    (input) => {
      expect(prepareArgv(input)).toEqual({ kind: "accept", args: input });
    },
  );

  it.each([
    [["--fast", "--ultrafast"], "Pass either --fast or --ultrafast, not both"],
    [["--fast", "--ultrafast", "--help"], "Pass either --fast or --ultrafast, not both"],
    [["--ultrafast", "--version", "--fast"], "Pass either --fast or --ultrafast, not both"],
    [
      ["--fast", "--wizard"],
      "--wizard cannot run a root tier toggle; run docks-kit --fast or docks-kit --ultrafast directly",
    ],
    [["--fast", "false"], "flag --fast does not take a value"],
    [["--ultrafast", "no"], "flag --ultrafast does not take a value"],
  ] as const)(
    "refuses %j before Effect runs a global action or reads a subcommand",
    (input, message) => {
      expect(prepareArgv(input)).toEqual({ kind: "reject", message, exitCode: 2 });
    },
  );

  it.each([
    [
      "rejects an unknown subcommand before blaming one of its flags",
      ["snyc", "--dry-run"],
      "unknown command 'snyc'",
    ],
    [
      "rejects an Object.prototype name as an unknown subcommand instead of crashing",
      ["toString", "--dry-run"],
      "unknown command 'toString'",
    ],
    [
      "rejects a removed subcommand before blaming one of its flags",
      ["harnesses", "--bogus"],
      "unknown command 'harnesses'",
    ],
    [
      "rejects a repeated value-taking global action rather than silently keeping the first",
      ["--completions", "bash", "--completions", "zsh"],
      "flag --completions was given more than once",
    ],
  ] as const)("%s", (_name, input, message) => {
    expect(prepareArgv(input)).toEqual({ kind: "reject", message, exitCode: 2 });
  });

  it.each([
    [
      "rejects an inline value for the sync dry-run boolean",
      ["sync", "--dry-run=false"],
      "--dry-run",
    ],
    ["rejects an inline value for the tidy apply boolean", ["tidy", "--apply=false"], "--apply"],
    [
      "rejects a separate boolean literal after the sync dry-run boolean",
      ["sync", "--dry-run", "false"],
      "--dry-run",
    ],
    [
      "rejects a separate numeric literal after the dry-run boolean",
      ["sync", "--dry-run", "0"],
      "--dry-run",
    ],
    [
      "rejects a separate boolean literal after the verbose boolean",
      ["sync", "--verbose", "no"],
      "--verbose",
    ],
    [
      "rejects a separate boolean literal after the update no-sync boolean",
      ["update", "--no-sync", "false"],
      "--no-sync",
    ],
  ] as const)("%s", (_name, input, flag) => {
    expect(prepareArgv(input)).toEqual({
      kind: "reject",
      message: `flag ${flag} does not take a value`,
      exitCode: 2,
    });
  });

  it.each([
    [
      "rejects duplicate uses of a non-repeatable boolean flag",
      ["sync", "--dry-run", "--dry-run"],
      "--dry-run",
    ],
    [
      "rejects duplicate uses of a non-repeatable value flag",
      ["tidy", "--repo", "a", "--repo", "b"],
      "--repo",
    ],
    [
      "treats a short alias and its canonical spelling as the same flag",
      ["sync", "-v", "--verbose"],
      "--verbose",
    ],
    [
      "rejects duplicate uses of a non-repeatable global flag",
      ["--log-level", "debug", "--log-level", "info"],
      "--log-level",
    ],
  ] as const)("%s", (_name, input, flag) => {
    expect(prepareArgv(input)).toEqual({
      kind: "reject",
      message: `flag ${flag} was given more than once`,
      exitCode: 2,
    });
  });
});

describe("subcommand resolution", () => {
  it.each([
    [
      "skips a separate global flag value and resolves sync",
      ["--log-level", "debug", "sync"],
      "sync",
    ],
    ["skips an inline global flag value and resolves sync", ["--log-level=debug", "sync"], "sync"],
    ["uses the first positional word as the subcommand", ["docs", "sync"], "docs"],
    ["returns no subcommand for an empty invocation", [], undefined],
    ["returns no subcommand for a root global flag", ["--help"], undefined],
  ] as const)("%s", (_name, input, expected) => {
    expect(subcommandName(input)).toBe(expected);
  });
});

describe("registered subcommands", () => {
  it.each(REGISTERED_SUBCOMMANDS)("resolves every registered subcommand: %s", (name) => {
    expect(COMMANDS.map((command) => command.name)).toEqual(REGISTERED_SUBCOMMANDS);
    expect(subcommandName([name])).toBe(name);
    // Every word after `plan`, `agent-docs`, `skill`, or `tests` reaches its dispatcher unparsed, so its own usage line
    // answers `--help`.
    const raw = ["plan", "agent-docs", "skill", "tests"].includes(name);
    const args = raw ? [name, "--", "--help"] : [name, "--help"];
    expect(prepareArgv([name, "--help"])).toEqual({ kind: "accept", args });
  });

  it("checks a flag before plan and passes each later word to the plan dispatcher", () => {
    expect(prepareArgv(["plan", "show", "198", "--body"])).toEqual({
      kind: "accept",
      args: ["plan", "--", "show", "198", "--body"],
    });
    expect(prepareArgv(["--verbose", "plan", "list"]).kind).not.toBe("accept");
  });

  it("checks a flag before agent-docs and passes each later word to the agent-docs dispatcher", () => {
    expect(prepareArgv(["agent-docs", "agent-first", "check", "--strict", "docs"])).toEqual({
      kind: "accept",
      args: ["agent-docs", "--", "agent-first", "check", "--strict", "docs"],
    });
    expect(prepareArgv(["--verbose", "agent-docs", "pr-template", "detect"]).kind).not.toBe(
      "accept",
    );
  });

  it("checks a flag before skill and passes each later word to the skill dispatcher", () => {
    expect(prepareArgv(["skill", "guard", "--strict", "--per-file", ".agents/skills"])).toEqual({
      kind: "accept",
      args: ["skill", "--", "guard", "--strict", "--per-file", ".agents/skills"],
    });
    expect(prepareArgv(["--verbose", "skill", "score"]).kind).not.toBe("accept");
  });
});

describe("raw argument commands", () => {
  it("passes raw words only to a command whose only parameter is one variadic argument", () => {
    const words = Argument.String("words").pipe(Argument.variadic());
    const run = () => Effect.void;
    const commands = [
      Command.make("raw", { words }, run),
      Command.make("flagged", { words, strict: Flag.Boolean("strict") }, run),
      Command.make("optional", { word: Argument.String("word").pipe(Argument.optional) }, run),
      Command.make("two", { action: Argument.String("action"), words }, run),
    ];

    const surfaces = buildSurfaces(rootCommand, commands, GlobalFlag.BuiltIns);

    expect([...surfaces.rawArgumentCommands]).toEqual(["raw"]);
  });
});
