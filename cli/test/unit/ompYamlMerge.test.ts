import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { mergeOmpConfig, mergeOmpModels } from "../../src/engine-native/ompYaml";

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

  it("names models.yml in its diagnostics", () => {
    expect(mergeOmpModels("value: 1\n", "- first\n")).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OmpYamlInvalid",
        message: "Deployed omp models.yml YAML root must be a mapping",
      },
    });
  });
});
