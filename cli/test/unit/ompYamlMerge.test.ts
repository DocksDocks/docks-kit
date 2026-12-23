import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Predicate, Result } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { mergeOmpConfig, mergeOmpModels, prepareConfig } from "../../src/omp/ompYaml";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const RELEASE_HOME = join(
  REPO_DIR,
  "cli",
  "test",
  "fixtures",
  "home-release-0.40.0",
  ".omp",
  "agent",
);
const read = (dir: string, name: string): string => readFileSync(join(dir, name), "utf8");

/** The merged config.yml text; a refused merge fails the case. */
const mergeConfig = (sot: string, deployed: string): string =>
  Result.getOrThrow(mergeOmpConfig(sot, deployed));

describe("omp YAML merge", () => {
  it("recurses into nested mappings", () => {
    const merged = mergeConfig("a: { b: 1 }\n", "a: { c: 2 }\n");

    expect(parse(merged)).toEqual({ a: { b: 1, c: 2 } });
  });

  it("replaces a deployed sequence with the SoT sequence", () => {
    const merged = mergeConfig(
      "models:\n  - kit/model\n",
      "models:\n  - user/first\n  - user/second\n",
    );

    expect(parse(merged)).toEqual({ models: ["kit/model"] });
  });

  it("replaces a deployed scalar with the SoT scalar", () => {
    const merged = mergeConfig("theme: kit\n", "theme: user\n");

    expect(parse(merged)).toEqual({ theme: "kit" });
  });

  it("keeps a deployed-only top-level key", () => {
    const merged = mergeConfig("managed: true\n", "userOnly: preserved\n");

    expect(parse(merged)).toEqual({ managed: true, userOnly: "preserved" });
  });

  it("keeps an unknown deployed-only role under retry.fallbackChains", () => {
    const merged = mergeConfig(
      "retry:\n  fallbackChains:\n    coding:\n      - kit/model\n",
      "retry:\n  fallbackChains:\n    releaseManager:\n      - user/model\n",
    );

    expect(parse(merged)).toEqual({
      retry: {
        fallbackChains: {
          coding: ["kit/model"],
          releaseManager: ["user/model"],
        },
      },
    });
  });

  it("drops deployed-only slash keys under retry.fallbackChains while keeping role siblings", () => {
    const merged = mergeConfig(
      "retry:\n  fallbackChains:\n    coding:\n      - kit/model\n",
      [
        "retry:",
        "  fallbackChains:",
        "    reviewer:",
        "      - user/reviewer",
        '    "provider/*":',
        "      - user/wildcard",
        '    "vendor/model":',
        "      - user/model",
        "",
      ].join("\n"),
    );

    expect(parse(merged)).toEqual({
      retry: {
        fallbackChains: {
          coding: ["kit/model"],
          reviewer: ["user/reviewer"],
        },
      },
    });
  });

  it("keeps a deployed-only slash key outside retry.fallbackChains", () => {
    const merged = mergeConfig(
      "modelRoles:\n  coding: kit/model\n",
      'modelRoles:\n  "provider/*": user/model\n',
    );

    expect(parse(merged)).toEqual({
      modelRoles: {
        coding: "kit/model",
        "provider/*": "user/model",
      },
    });
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", " \n\t\n"],
    ["null scalar", "null\n"],
  ])("returns SoT bytes for a %s deployed file", (_case, deployed) => {
    const sotText = "# managed\nvalue: 1\n";

    expect(mergeConfig(sotText, deployed)).toBe(sotText);
  });

  it("preserves a SoT comment on its managed key while merging user settings", () => {
    const merged = mergeConfig("# managed by docks-kit\nvalue: 1\n", "userOnly: true\n");

    expect(merged).toContain("# managed by docks-kit\nvalue: 1");
    expect(parse(merged)).toEqual({ value: 1, userOnly: true });
  });

  it("fails with OmpYamlInvalid for invalid deployed YAML", () => {
    expect(mergeOmpConfig("value: 1\n", "[unterminated\n")).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: expect.stringMatching(/^Invalid deployed omp config\.yml YAML:/),
      },
    });
  });

  it("fails with OmpYamlInvalid when the deployed root is a sequence", () => {
    expect(mergeOmpConfig("value: 1\n", "- first\n- second\n")).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: "Deployed omp config.yml YAML root must be a mapping",
      },
    });
  });

  // models.yml is user territory for credentials and custom models, so the
  // config-only wildcard pruning must not reach it even at the same path.
  it("keeps every deployed-only key in models.yml, including fallback-chain wildcards", () => {
    const deployed =
      "retry:\n  fallbackChains:\n    openai/*: [b]\nproviders:\n  mine:\n    apiKey: secret\n";
    const sot = "providers:\n  openai-codex:\n    modelOverrides: {}\n";

    expect(parse(Result.getOrThrow(mergeOmpModels(sot, deployed)))).toEqual({
      providers: { "openai-codex": { modelOverrides: {} }, mine: { apiKey: "secret" } },
      retry: { fallbackChains: { "openai/*": ["b"] } },
    });
  });

  it("gives the omp files of release 0.40.0 the shipped model roles and the GPT-6.3 Astra ladder", () => {
    const sotDir = join(REPO_DIR, "SoT", ".omp");
    const sotConfig = read(sotDir, "config.yml");
    const releaseConfigText = read(RELEASE_HOME, "config.yml");
    const config = mergeConfig(sotConfig, releaseConfigText);
    const sot: unknown = parse(sotConfig);
    if (!Predicate.isObject(sot)) throw new Error("Expected an omp config mapping");
    const display = sot["display"];
    if (display !== undefined && display !== null && typeof display !== "object") {
      throw new Error("Expected an omp display mapping");
    }
    expect(parse(config)).toEqual({
      ...sot,
      display: { ...display, showTokenUsage: true },
    });
    expect(parse(config)).toMatchObject({
      modelRoles: {
        astra: "openai-codex/gpt-6.3-astra:xhigh",
        reviewer: "openai-codex/gpt-6.3-astra:medium",
        code_reviewer: "openai-codex/gpt-6.3-astra:medium",
        plan_reviewer: "openai-codex/gpt-6.3-astra:medium",
      },
      modelTags: { astra: { name: "GPT-6.3 Astra" } },
      retry: { fallbackChains: { fable: ["openai-codex/gpt-6.3-astra:xhigh"] } },
    });
    const releaseModels = read(RELEASE_HOME, "models.yml");
    const models = Result.getOrThrow(mergeOmpModels(read(sotDir, "models.yml"), releaseModels));
    const oldOverride = ["providers", "openai-codex", "modelOverrides", "gpt-6.2-astra"];
    const at = (value: unknown): unknown =>
      oldOverride.reduce<unknown>(
        (node, key) =>
          typeof node === "object" && Predicate.hasProperty(node, key) ? node[key] : undefined,
        value,
      );
    expect(at(parse(releaseModels))).toBeDefined();
    expect(at(parse(models))).toEqual(at(parse(releaseModels)));
    expect(parse(models)).toHaveProperty(
      ["providers", "openai-codex", "modelOverrides", "gpt-6.3-astra", "thinking"],
      {
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max", "persistent"],
        defaultLevel: "xhigh",
      },
    );
  });

  it("names models.yml in its diagnostics", () => {
    expect(mergeOmpModels("value: 1\n", "- first\n")).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: "Deployed omp models.yml YAML root must be a mapping",
      },
    });
  });

  it("refuses alias rebinding in models.yml and on anchored mapping keys", () => {
    expect(
      mergeOmpModels("managed: kit\n", "other: &x old\nmanaged: &x chosen\nref: *x\n"),
    ).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "OmpYamlInvalid", message: expect.stringContaining("*x") },
    });

    expect(mergeOmpModels("managed: kit\n", "&k first: 1\n&k managed: 2\nref: *k\n")).toMatchObject(
      {
        _tag: "Failure",
        failure: { _tag: "OmpYamlInvalid", message: expect.stringContaining("*k") },
      },
    );
  });

  it("fast-paths round-trip-stable identical models.yml and rejects invalid identical YAML", () => {
    const sot = read(join(REPO_DIR, "SoT", ".omp"), "models.yml");
    expect(Result.getOrThrow(mergeOmpModels(sot, sot))).toBe(sot);
    expect(Result.getOrThrow(mergeOmpModels(sot, sot))).toBe(sot);
    expect(Result.getOrThrow(mergeOmpModels("a:   1\n", "a:   1\n"))).toBe("a: 1\n");
    expect(mergeOmpModels("[unterminated\n", "[unterminated\n")).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: expect.stringMatching(/^Invalid deployed omp models\.yml YAML:/),
      },
    });
  });

  it("keeps URLs and shell && without breaking alias checks", () => {
    const deployed =
      'url: "https://example.com?a=1&b=2"\ncmd: "echo a && echo b"\nuserOnly: true\n';
    expect(parse(mergeConfig("managed: true\n", deployed))).toEqual({
      managed: true,
      url: "https://example.com?a=1&b=2",
      cmd: "echo a && echo b",
      userOnly: true,
    });
    expect(
      mergeOmpModels("managed:\n  key: 1\n", "user: &x 1\nmanaged:\n  ref: *x\n"),
    ).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: "Unresolved alias (the anchor must be set before the alias): x",
      },
    });
  });

  it("rejects invalid merged YAML from tagged or non-string keys even without retired paths", () => {
    expect(prepareConfig("managed: true\n", 'user: { !!float 1.: A, "1": B }\n')).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: expect.stringMatching(/^Invalid merged omp config\.yml YAML:/),
      },
    });

    expect(prepareConfig("user:\n  1: A\n", "user:\n  1: B\n")).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: expect.stringMatching(/^Invalid merged omp config\.yml YAML:/),
      },
    });

    expect(
      prepareConfig("managed: true\n", 'items:\n  - { !!float 1.: A, "1": B }\n'),
    ).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: expect.stringMatching(/^Invalid merged omp config\.yml YAML:/),
      },
    });
  });

  it("rejects invalid merged YAML from tagged values, nested sequence items, and tagged collections", () => {
    for (const deployed of [
      "user: !!foo%25bar text\n",
      "items:\n  - [!!foo%25bar text]\n",
      "user: !!foo%25bar\n  a: 1\n",
      "items: !!foo%25bar\n  - 1\n",
    ]) {
      expect(prepareConfig("managed: true\n", deployed)).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "OmpYamlInvalid",
          message: expect.stringMatching(/^Invalid merged omp config\.yml YAML:/),
        },
      });
    }
  });

  it("drops retired kit bash deny patterns while keeping user-authored rules intact", () => {
    const sot = read(join(REPO_DIR, "SoT", ".omp"), "config.yml");
    const deployed = [
      "bash:",
      "  patterns:",
      '    - { match: "rm *-*f* /*", approval: deny }',
      '    - { match: "*git push *$*", approval: deny }',
      '    - { match: "*git push *`*", approval: deny }',
      '    - { match: "user-guard *", approval: deny }',
      '    - { match: "user-check *", approval: prompt }',
      "",
    ].join("\n");

    const merged: unknown = parse(mergeConfig(sot, deployed));
    if (!Predicate.isObject(merged) || !Predicate.isObject(merged["bash"])) {
      throw new Error("Expected bash config");
    }
    const rawPatterns = merged["bash"]["patterns"];
    if (!Array.isArray(rawPatterns)) throw new Error("Expected bash.patterns array");
    const patterns = rawPatterns.map((entry: unknown) => {
      if (
        !Predicate.isObject(entry) ||
        typeof entry["match"] !== "string" ||
        typeof entry["approval"] !== "string"
      ) {
        throw new Error("Malformed bash pattern entry");
      }
      return { match: entry["match"], approval: entry["approval"] };
    });
    expect(patterns.some((rule) => rule.match === "rm *-*f* /*")).toBe(false);
    expect(patterns.some((rule) => rule.match === "*git push *$*")).toBe(false);
    expect(patterns.some((rule) => rule.match === "*git push *`*")).toBe(false);
    expect(patterns).toContainEqual({ match: "user-guard *", approval: "deny" });
    expect(patterns).toContainEqual({ match: "user-check *", approval: "prompt" });
  });

  it("keeps deployed bash patterns with extra whitespace or extra mapping keys instead of treating them as retired", () => {
    const sot = read(join(REPO_DIR, "SoT", ".omp"), "config.yml");
    const deployed = [
      "bash:",
      "  patterns:",
      '    - { match: "*git  push *$*", approval: deny }',
      '    - { match: "rm *-*f* /*", approval: deny, env: { FOO: "1" } }',
      '    - { match: "*git push *$*", approval: prompt }',
      '    - { match: "rm *-*f* /*", approval: deny }',
      "",
    ].join("\n");

    const merged: unknown = parse(mergeConfig(sot, deployed));
    if (!Predicate.isObject(merged) || !Predicate.isObject(merged["bash"])) {
      throw new Error("Expected bash config");
    }
    const rawPatterns = merged["bash"]["patterns"];
    if (!Array.isArray(rawPatterns)) throw new Error("Expected bash.patterns array");
    expect(
      rawPatterns.some(
        (entry: unknown) =>
          Predicate.isObject(entry) &&
          entry["match"] === "*git  push *$*" &&
          entry["approval"] === "deny",
      ),
    ).toBe(true);
    expect(
      rawPatterns.some(
        (entry: unknown) =>
          Predicate.isObject(entry) &&
          entry["match"] === "rm *-*f* /*" &&
          entry["approval"] === "deny" &&
          Predicate.isObject(entry["env"]) &&
          entry["env"]["FOO"] === "1",
      ),
    ).toBe(true);
    expect(
      rawPatterns.some(
        (entry: unknown) =>
          Predicate.isObject(entry) &&
          entry["match"] === "*git push *$*" &&
          entry["approval"] === "prompt",
      ),
    ).toBe(true);
    expect(
      rawPatterns.some(
        (entry: unknown) =>
          Predicate.isObject(entry) &&
          Object.keys(entry).length === 2 &&
          entry["match"] === "rm *-*f* /*" &&
          entry["approval"] === "deny",
      ),
    ).toBe(false);
  });
});
