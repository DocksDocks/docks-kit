/**
 * The shape of the kit's omp `bash.patterns` and their sync merge. The approval decision of each
 * command is not checked here: `cli/sdk-check/approval-check.ts` evaluates the approval cases of
 * the kit with the pinned omp SDK (`bun run check:sdk`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { mergeOmpConfig } from "../../src/omp/ompYaml";
import { kitHome } from "../../src/kitHome";

type Approval = "allow" | "prompt" | "deny";

/** One `bash.patterns` rule. */
interface BashRule {
  readonly match: string;
  readonly approval: Approval;
}

const KIT_HOME = await Effect.runPromise(kitHome().pipe(Effect.provide(BunServices.layer)));
const SOT_TEXT = readFileSync(join(KIT_HOME, "SoT", ".omp", "config.yml"), "utf8");

function isApproval(value: unknown): value is Approval {
  return value === "allow" || value === "prompt" || value === "deny";
}

function bashPatterns(text: string): Array<BashRule> {
  const config: unknown = parse(text);
  const bash =
    typeof config === "object" && config !== null && "bash" in config ? config.bash : undefined;
  const patterns =
    typeof bash === "object" && bash !== null && "patterns" in bash ? bash.patterns : undefined;
  if (!Array.isArray(patterns)) throw new Error("config.yml declares no bash.patterns list");
  return patterns.map((rule: unknown) => {
    if (
      typeof rule !== "object" ||
      rule === null ||
      !("match" in rule) ||
      typeof rule.match !== "string" ||
      !("approval" in rule) ||
      !isApproval(rule.approval)
    ) {
      throw new Error(`malformed bash.patterns entry: ${JSON.stringify(rule)}`);
    }
    return { match: rule.match, approval: rule.approval };
  });
}

const KIT_RULES = bashPatterns(SOT_TEXT);

describe("omp bash.patterns of the kit", () => {
  // A subagent rejects every prompt, so the kit ships none. Every deny precedes every allow, so no
  // kit allow comes before a deny.
  it("ships no prompt rule and lists every deny before the allows", () => {
    const approvals = KIT_RULES.map(({ approval }) => approval);
    expect(approvals).not.toContain("prompt");
    expect(approvals.indexOf("allow")).toBeGreaterThan(approvals.lastIndexOf("deny"));
  });

  it("allows no rm", () => {
    expect(
      KIT_RULES.filter(({ match, approval }) => approval === "allow" && /(^|\/)rm\b/.test(match)),
    ).toEqual([]);
  });

  it("keeps 3x symmetry across bare, path-qualified, and prefixed rm and sudo rm denies", () => {
    const tailsFor = (prefix: string): Array<string> =>
      KIT_RULES.filter(
        ({ match, approval }) => approval === "deny" && match.startsWith(prefix),
      ).map(({ match }) => match.slice(prefix.length));

    const bareRm = tailsFor("rm ");
    const slashRm = tailsFor("*/rm ");
    const prefixedRm = tailsFor("* rm ");
    expect(bareRm.length).toBeGreaterThan(0);
    expect(slashRm).toEqual(bareRm);
    expect(prefixedRm).toEqual(bareRm);

    const bareSudo = tailsFor("sudo ");
    const slashSudo = tailsFor("*/sudo ");
    const prefixedSudo = tailsFor("* sudo ");
    expect(bareSudo.length).toBeGreaterThan(0);
    expect(slashSudo).toEqual(bareSudo);
    expect(prefixedSudo).toEqual(bareSudo);
  });
});

describe("omp bash.patterns sync merge", () => {
  const userRules = [
    "bash:",
    "  allowCompoundCommands: false",
    "  patterns:",
    '    - match: "rm -rf build"',
    "      approval: allow",
    '    - match: "trash *"',
    "      approval: prompt",
    '    - match: "curl *"',
    "      approval: prompt",
    '    - match: "git clean *"',
    "      approval: deny",
    "",
  ].join("\n");

  const byApproval = (approval: Approval): Array<BashRule> =>
    KIT_RULES.filter((rule) => rule.approval === approval);

  /** The merged config.yml text; a refused merge fails the case. */
  const merge = (sot: string, deployed: string): string =>
    Result.getOrThrow(mergeOmpConfig(sot, deployed));

  it("deploys the kit rules unchanged into a config without bash.patterns", () => {
    expect(bashPatterns(merge(SOT_TEXT, "userOnly: true\n"))).toEqual(KIT_RULES);
  });

  // The approval cases of the SDK check evaluate this merged order (`MERGED`).
  it("puts user denies and prompts ahead of every kit allow, and user allows ahead of kit allows", () => {
    const merged = merge(SOT_TEXT, userRules);

    expect(bashPatterns(merged)).toEqual([
      ...byApproval("deny"),
      { match: "git clean *", approval: "deny" },
      { match: "trash *", approval: "prompt" },
      { match: "curl *", approval: "prompt" },
      { match: "rm -rf build", approval: "allow" },
      ...byApproval("allow"),
    ]);
    expect(parse(merged)).toHaveProperty(["bash", "allowCompoundCommands"], false);
  });

  // A user deny and a user prompt can share a match. The deny moves first on the next sync, also
  // when the deployed file lists the prompt first.
  it("moves a user deny ahead of a user prompt that matches the same command", () => {
    const shadowed = [
      "bash:",
      "  patterns:",
      '    - match: "git clean -x *"',
      "      approval: prompt",
      '    - match: "git clean -x *"',
      "      approval: deny",
      "",
    ].join("\n");

    const rules = bashPatterns(merge(SOT_TEXT, shadowed));

    expect(rules.filter(({ match }) => match === "git clean -x *")).toEqual([
      { match: "git clean -x *", approval: "deny" },
      { match: "git clean -x *", approval: "prompt" },
    ]);
  });

  // The kit ships no prompt today, so a small SoT pins where a kit prompt goes.
  it("orders a kit prompt after user prompts and ahead of user and kit allows", () => {
    const sot = [
      "bash:",
      "  patterns:",
      '    - { match: "kit-deny *", approval: deny }',
      '    - { match: "kit-prompt *", approval: prompt }',
      '    - { match: "kit-allow *", approval: allow }',
      "",
    ].join("\n");
    const deployed = [
      "bash:",
      "  patterns:",
      '    - { match: "user-allow *", approval: allow }',
      '    - { match: "user-prompt *", approval: prompt }',
      '    - { match: "user-deny *", approval: deny }',
      "",
    ].join("\n");

    expect(bashPatterns(merge(sot, deployed)).map(({ match }) => match)).toEqual([
      "kit-deny *",
      "user-deny *",
      "user-prompt *",
      "kit-prompt *",
      "user-allow *",
      "kit-allow *",
    ]);
  });

  it("is idempotent and does not duplicate a deployed kit rule", () => {
    const once = merge(SOT_TEXT, userRules);
    const twice = merge(SOT_TEXT, once);

    expect(twice).toBe(once);
    expect(bashPatterns(twice)).toHaveLength(KIT_RULES.length + 4);
  });

  it("treats a respaced or recased copy of a kit rule as the kit rule", () => {
    const deployed = 'bash:\n  patterns:\n    - match: " rm  *   ~"\n      approval: DENY\n';

    expect(bashPatterns(merge(SOT_TEXT, deployed))).toEqual(KIT_RULES);
  });

  it("drops retired kit denies on upgrade while keeping user-authored rules intact", () => {
    const deployed = [
      "bash:",
      "  patterns:",
      '    - { match: "rm *-*f* /*", approval: deny }',
      '    - { match: "rm *-*F* /*", approval: deny }',
      '    - { match: "* rm *-*f* /*", approval: deny }',
      '    - { match: "* rm *-*F* /*", approval: deny }',
      '    - { match: "*/rm *-*f* /*", approval: deny }',
      '    - { match: "*/rm *-*F* /*", approval: deny }',
      '    - { match: "*git push *$*", approval: deny }',
      '    - { match: "*git push *`*", approval: deny }',
      '    - { match: "rm *-*f* /*", approval: prompt }',
      '    - { match: "custom-deny *", approval: deny }',
      '    - { match: "custom-allow *", approval: allow }',
      "",
    ].join("\n");

    expect(bashPatterns(merge(SOT_TEXT, deployed))).toEqual([
      ...byApproval("deny"),
      { match: "custom-deny *", approval: "deny" },
      { match: "rm *-*f* /*", approval: "prompt" },
      { match: "custom-allow *", approval: "allow" },
      ...byApproval("allow"),
    ]);
  });
});
