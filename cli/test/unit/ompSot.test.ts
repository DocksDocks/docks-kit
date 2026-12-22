import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { OMP_RETIRED_VALUES } from "../../src/engine-native/ompRemovals";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const OMP_SOT = join(REPO_DIR, "SoT", ".omp");

function readSot(name: string): string {
  return readFileSync(join(OMP_SOT, name), "utf8");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value);
}

function ompConfig(): Record<string, unknown> {
  const parsed: unknown = parse(readSot("config.yml"));
  if (!isMapping(parsed)) throw new Error("SoT/.omp/config.yml must parse to a mapping");
  return parsed;
}

function configField<T>(
  map: Record<string, unknown>,
  key: string,
  valid: (value: unknown) => value is T,
): T {
  if (Object.hasOwn(map, key) && valid(map[key])) return map[key];
  throw new Error(`SoT/.omp/config.yml: missing or invalid ${key}`);
}

function isModelRoles(value: unknown): value is Record<string, string> {
  return isMapping(value) && Object.values(value).every((selector) => typeof selector === "string");
}

function isChain(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((selector) => typeof selector === "string");
}

function isChainMap(value: unknown): value is Record<string, ReadonlyArray<string>> {
  return isMapping(value) && Object.values(value).every(isChain);
}

function fallbackChains(config: Record<string, unknown>) {
  const retry = configField(config, "retry", isMapping);
  return configField(retry, "fallbackChains", isChainMap);
}

function hasPath(root: unknown, segments: ReadonlyArray<string>): boolean {
  let node = root;
  for (const segment of segments) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return false;
    node = node[segment];
  }
  return true;
}

describe("SoT omp tree", () => {
  // This override is the kit's worked example of a provider ladder redefinition.
  // Every level stays reachable from the in-session thinking control.
  it("declares the GPT-6.3 Astra thinking ladder with persistent through models.yml", () => {
    const models = parse(readSot("models.yml")) as unknown;
    expect(models).toHaveProperty(["providers", "openai-codex", "modelOverrides"], {
      "gpt-6.3-astra": {
        thinking: {
          mode: "effort",
          efforts: ["low", "medium", "high", "xhigh", "max", "persistent"],
          defaultLevel: "xhigh",
        },
      },
    });
  });

  // Every Anthropic role and retry moved to Opus 5.6 at the same levels.
  // A leftover `claude-opus-5:` or `claude-opus-5-5:` selector would keep a
  // role on a retired model.
  it("selects Opus 5.6 for Anthropic roles and retries, never the retired Opus 5 or 5.5 id", () => {
    const config = ompConfig();
    const roles = configField(config, "modelRoles", isModelRoles);
    expect(roles).toMatchObject({
      default: "anthropic/claude-opus-5-6:high",
      slow: "anthropic/claude-opus-5-6:xhigh",
      plan: "anthropic/claude-opus-5-6:xhigh",
      designer: "anthropic/claude-opus-5-6:high",
      vision: "anthropic/claude-opus-5-6:medium",
      task: "anthropic/claude-opus-5-6:high",
    });
    const chains = fallbackChains(config);
    expect(chains).toMatchObject({
      smol: ["anthropic/claude-opus-5-6:low"],
      tiny: ["anthropic/claude-opus-5-6:low"],
      commit: ["anthropic/claude-opus-5-6:medium"],
    });
    expect(
      [...Object.values(roles), ...Object.values(chains).flat()].filter((selector) =>
        /claude-opus-5(?:-5)?(?::|$)/.test(selector),
      ),
    ).toEqual([]);
  });

  it("keeps visible Astra and Fable roles at the end of the model switcher", () => {
    const config = ompConfig();
    expect(config["cycleOrder"]).toEqual(["smol", "default", "slow", "fable", "astra"]);
    expect(config["modelRoles"]).toHaveProperty("astra", "openai-codex/gpt-6.3-astra:xhigh");
    expect(config["modelRoles"]).toHaveProperty("fable", "anthropic/claude-fable-5-2:medium");
    expect(config["modelTags"]).toHaveProperty(["astra", "name"], "GPT-6.3 Astra");
    expect(config["modelTags"]).toHaveProperty(["fable", "name"], "Fable 5.2");
  });

  it("keeps the main session on its model and the cross-vendor role retries", () => {
    const chains = fallbackChains(ompConfig());
    expect(chains["default"]).toEqual([]);
    expect(chains["vision"]).toEqual(["openai-codex/gpt-6.2-sol:medium"]);
    expect(chains["astra"]).toEqual(["anthropic/claude-fable-5-2:medium"]);
    expect(chains["fable"]).toEqual(["openai-codex/gpt-6.3-astra:xhigh"]);
    expect(chains["task"]).toEqual(["openai-codex/gpt-6.2-sol:high"]);
  });

  // Each Astra selector moved to GPT-6.3 Astra at the same level. A leftover
  // selector would keep one role or retry on the previous generation.
  it("never selects a previous GPT-6.1 Sol, GPT-6 Astra, GPT-6.2 Astra, or GPT-6.1 Terra id", () => {
    const config = ompConfig();
    const roles = configField(config, "modelRoles", isModelRoles);
    const chains = fallbackChains(config);
    expect(
      [...Object.values(roles), ...Object.values(chains).flat()].filter((selector) =>
        /\/(?:gpt-6\.1-sol|gpt-6-astra|gpt-6\.2-astra|gpt-6\.1-terra)(?::|$)/.test(selector),
      ),
    ).toEqual([]);
  });

  it("runs the three reviewer roles on GPT-6.3 Astra medium through hidden roles and keeps Astra off every other subagent", () => {
    const config = ompConfig();
    const roles = configField(config, "modelRoles", isModelRoles);
    expect(roles).toMatchObject({
      task: "anthropic/claude-opus-5-6:high",
      smol: "openai-codex/gpt-6-luna:medium",
      commit: "openai-codex/gpt-6-luna:medium",
      tiny: "openai-codex/gpt-6-luna:low",
      reviewer: "openai-codex/gpt-6.3-astra:medium",
      code_reviewer: "openai-codex/gpt-6.3-astra:medium",
      plan_reviewer: "openai-codex/gpt-6.3-astra:medium",
    });
    const astraRoles = ["astra", "reviewer", "code_reviewer", "plan_reviewer"];
    expect(
      Object.entries(roles).filter(
        ([role, selector]) => !astraRoles.includes(role) && selector.includes("-astra"),
      ),
    ).toEqual([]);
    expect(config["modelTags"]).toHaveProperty(["reviewer", "hidden"], true);
    expect(config["modelTags"]).toHaveProperty(["code_reviewer", "hidden"], true);
    expect(config["modelTags"]).toHaveProperty(["plan_reviewer", "hidden"], true);
    const chains = fallbackChains(config);
    expect(chains).toHaveProperty("reviewer", ["anthropic/claude-sonnet-5-6:xhigh"]);
    expect(chains).toHaveProperty("code_reviewer", ["anthropic/claude-sonnet-5-6:xhigh"]);
    expect(chains).toHaveProperty("plan_reviewer", ["anthropic/claude-sonnet-5-6:xhigh"]);
    const task = configField(config, "task", isMapping);
    expect(task["capEffortAtParent"]).toBe(false);
    expect(task["agentModelOverrides"]).toEqual({
      reviewer: "@reviewer",
      "security-reviewer": "@reviewer",
      "code-reviewer": "@code_reviewer",
      "plan-reviewer": "@plan_reviewer",
    });
    // The reviewers take the main session's tier per provider, so the OpenAI
    // fast toggle reaches them; a fixed tier would ignore it.
    expect(task["agentServiceTierOverrides"]).toEqual({
      reviewer: "inherit",
      "security-reviewer": "inherit",
      "code-reviewer": "inherit",
      "plan-reviewer": "inherit",
    });
  });

  it("shows the request usage rows through display.usage.items, not the retired display.showTokenUsage", () => {
    expect(ompConfig()["display"]).toEqual({
      usage: {
        items: [
          "turn.time",
          "turn.tokens",
          "turn.cost",
          "request.stamp",
          "request.input",
          "request.output",
          "request.cache",
          "request.ttft",
          "request.rate",
        ],
      },
    });
  });

  // The SoT ships only values that differ from omp's defaults, and the owner
  // removed the advisor. `ompRemovals.ts` prunes each retired key from deployed
  // files, so the SoT shipping one again would fight that prune on every sync.
  it("declares no advisor setting and no key the retired-value inventory prunes", () => {
    const config = ompConfig();
    expect(config).not.toHaveProperty("advisor");
    expect(config["modelRoles"]).not.toHaveProperty("advisor");
    const chains = fallbackChains(config);
    expect(chains).not.toHaveProperty("advisor");
    const shipped = OMP_RETIRED_VALUES.map(({ path }) => path).filter((path) =>
      hasPath(config, path.split(".")),
    );
    expect(shipped).toEqual([]);
  });

  // The owner turned on these two omp 19.0.0 tools. omp ships both off.
  it("turns on the ast_grep tool and the checkpoint and rewind tools", () => {
    const config = ompConfig();
    expect(config["astGrep"]).toEqual({ enabled: true });
    expect(config["checkpoint"]).toEqual({ enabled: true });
  });

  // The additive merge keeps a deployed key the SoT lacks, so the --fast and
  // --ultrafast toggles survive sync only while the SoT leaves the tier alone.
  it("leaves tier.openai to the --fast and --ultrafast toggles", () => {
    expect(
      hasPath(ompConfig(), ["tier", "openai"]),
      "do not ship tier.openai: sync would reset the user's --fast or --ultrafast choice",
    ).toBe(false);
  });

  // omp retired `providers.webSearchOrder`. It expands the key in memory into
  // `modelRoles.web` plus `retry.fallbackChains.web` and then drops it, and it
  // never writes that expansion back. The kit declares both keys instead. An
  // explicit chain replaces omp's built-in web order wholesale. The owner
  // removed every older-model entry on purpose; any other shortened list drops
  // providers rather than reordering them.
  it("declares a complete web search chain without the retired webSearchOrder key", () => {
    const config = ompConfig();
    expect(hasPath(config, ["providers", "webSearchOrder"])).toBe(false);
    expect(config["modelRoles"]).toHaveProperty("web", "web/firecrawl");
    const chains = fallbackChains(config);
    const web = chains["web"];
    expect(web).toHaveLength(20);
    expect(new Set(web).size).toBe(20);
    expect(web[0]).toBe("web/exa");
    expect(web.at(-1)).toBe("web/public");
    expect(web.join(" ")).not.toMatch(
      /gemini-2[.-]5-flash|claude-haiku-4[.-]5|gpt-5[.-][56]|grok-4[.-]5/i,
    );
  });
});
