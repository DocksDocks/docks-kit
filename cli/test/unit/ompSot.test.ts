import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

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
  it("never selects a retired Anthropic, OpenAI, or web-search model id", () => {
    const config = ompConfig();
    const roles = configField(config, "modelRoles", isModelRoles);
    const chains = fallbackChains(config);
    const selectors = [...Object.values(roles), ...Object.values(chains).flat()];
    expect(
      selectors.filter((selector) =>
        /claude-opus-5(?:-5)?(?::|$)|\/(?:gpt-6\.1-sol|gpt-6-astra|gpt-6\.2-astra|gpt-6\.1-terra)(?::|$)|gemini-2[.-]5-flash|claude-haiku-4[.-]5|gpt-5[.-][56]|grok-4[.-]5/i.test(
          selector,
        ),
      ),
    ).toEqual([]);
  });

  it("keeps the main session on its model without a default fallback chain", () => {
    expect(fallbackChains(ompConfig())["default"]).toEqual([]);
  });

  it("keeps Astra off non-reviewers, hides reviewer roles, uncaps effort, and inherits reviewer service tiers", () => {
    const config = ompConfig();
    const roles = configField(config, "modelRoles", isModelRoles);
    const chains = fallbackChains(config);
    const reviewerRoles = ["reviewer", "code_reviewer", "plan_reviewer"];
    const astraRoles = ["astra", ...reviewerRoles];
    const astraChains = ["fable", ...reviewerRoles];
    expect(
      Object.entries(roles).filter(
        ([role, selector]) => !astraRoles.includes(role) && /astra/i.test(selector),
      ),
    ).toEqual([]);
    expect(
      Object.entries(chains).filter(
        ([role, chain]) =>
          !astraChains.includes(role) && chain.some((selector) => /astra/i.test(selector)),
      ),
    ).toEqual([]);
    expect(config["modelTags"]).toHaveProperty(["reviewer", "hidden"], true);
    expect(config["modelTags"]).toHaveProperty(["code_reviewer", "hidden"], true);
    expect(config["modelTags"]).toHaveProperty(["plan_reviewer", "hidden"], true);
    expect(config["modelTags"]).toHaveProperty(["review_verifier", "hidden"], true);
    expect(roles["review_verifier"]).toMatch(/^anthropic\//);
    expect(chains["review_verifier"]).toEqual(["anthropic/claude-opus-5-6:medium"]);
    const task = configField(config, "task", isMapping);
    expect(task["capEffortAtParent"]).toBe(false);
    expect(task["agentModelOverrides"]).toEqual({
      reviewer: "@reviewer",
      "security-reviewer": "@reviewer",
      "code-reviewer": "@code_reviewer",
      "plan-reviewer": "@plan_reviewer",
      "review-verifier": "@review_verifier",
    });
    // The reviewers take the main session's tier per provider, so the OpenAI
    // fast toggle reaches them; a fixed tier would ignore it.
    expect(task["agentServiceTierOverrides"]).toEqual({
      reviewer: "inherit",
      "security-reviewer": "inherit",
      "code-reviewer": "inherit",
      "plan-reviewer": "inherit",
      "review-verifier": "inherit",
    });
  });

  it("declares no advisor setting", () => {
    const config = ompConfig();
    expect(config).not.toHaveProperty("advisor");
    expect(config["modelRoles"]).not.toHaveProperty("advisor");
    expect(fallbackChains(config)).not.toHaveProperty("advisor");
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

  it("declares a deduplicated web search chain without the retired webSearchOrder key", () => {
    const config = ompConfig();
    expect(hasPath(config, ["providers", "webSearchOrder"])).toBe(false);
    const roles = configField(config, "modelRoles", isModelRoles);
    expect(roles["web"]).toBeTruthy();
    const web = fallbackChains(config)["web"] ?? [];
    expect(web.length).toBeGreaterThan(0);
    expect(new Set(web).size).toBe(web.length);
  });
});
