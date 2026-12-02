import { describe, expect, it } from "vitest";

import { mergeOmpConfig, mergeOmpModels } from "../../src/engine-native/ompYaml";

/** The `Result` of a merge that fails with `OmpYamlInvalid` and `message`. */
const refused = (message: unknown) => ({
  _tag: "Failure",
  failure: { _tag: "OmpYamlInvalid", message },
});

describe("omp YAML document boundaries", () => {
  it("names the file when models.yml or SoT config.yml is malformed", () => {
    expect(mergeOmpModels("value: 1\n", "[unterminated\n")).toMatchObject(
      refused(expect.stringMatching(/^Invalid deployed omp models\.yml YAML:/)),
    );
    expect(mergeOmpConfig("[unterminated\n", "value: 1\n")).toMatchObject(
      refused(expect.stringMatching(/^Invalid SoT omp config\.yml YAML:/)),
    );
  });

  it("rejects a non-null deployed scalar instead of overwriting user config", () => {
    expect(mergeOmpConfig("managed: true\n", "invalid-root\n")).toMatchObject(
      refused("Deployed omp config.yml YAML root must be a mapping"),
    );
  });

  it("rejects a missing SoT document when the deployed file has data", () => {
    expect(mergeOmpConfig("", "value: 1\n")).toMatchObject(
      refused("SoT omp config.yml YAML root must be a mapping"),
    );
  });

  it("fails with the YAML library message when the merge leaves an alias before its anchor", () => {
    // The deployed file is valid: its anchor comes first. The merge keeps both
    // nodes but emits the SoT key order, so the managed mapping with the kept
    // alias comes before the deployed-only anchored key.
    expect(
      mergeOmpConfig("managed:\n  key: 1\n", "user: &x 1\nmanaged:\n  ref: *x\n"),
    ).toMatchObject(refused("Unresolved alias (the anchor must be set before the alias): x"));
  });
});
