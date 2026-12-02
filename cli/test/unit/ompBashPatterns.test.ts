/**
 * Policy outcomes of the kit's omp `bash.patterns`, resolved by the ported omp
 * approval path in `../lib/ompBashPatterns`: pattern selection, the critical
 * command check, and the kit's `tools.approvalMode: yolo`. Under yolo, a command
 * no rule matches runs, a critical command that no rule matches runs too, and
 * a prompt rule asks, also on a critical command (omp 19.2.1 order). omp
 * rejects a prompt in a subagent, because a subagent has no interactive UI.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { mergeOmpConfig } from "../../src/engine-native/ompYaml";
import { kitHome } from "../../src/kitHome";
import { ALLOWED, DENIED, mountedCandidates } from "../lib/ompGuardCases";
import {
  isOmpCritical,
  kitBashRules,
  ompApproval,
  ompYoloOutcome,
  type OmpApproval,
  type OmpBashRule,
} from "../lib/ompBashPatterns";

const SOT_TEXT = readFileSync(join(kitHome(), "SoT", ".omp", "config.yml"), "utf8");

function bashPatterns(text: string): Array<OmpBashRule> {
  return kitBashRules(parse(text));
}

const KIT_RULES = bashPatterns(SOT_TEXT);

describe("mounted guard cases", () => {
  it("keep only the denied rows that fit in one single-quoted mounted argument", () => {
    expect(mountedCandidates).not.toContain("git push origin $BRANCH");
    expect(mountedCandidates).toContain("find . -delete");
  });
});

describe("omp bash.patterns policy under yolo", () => {
  it.each(DENIED)("denies %s", (command) => {
    expect(ompYoloOutcome(KIT_RULES, command)).toBe("deny");
  });

  it.each(ALLOWED)("allows %s", (command) => {
    expect(ompYoloOutcome(KIT_RULES, command)).toBe("allow");
  });

  // Each spelling skips the hooks on git 2.53.0. git accepts a unique prefix
  // of --no-verify; a shorter prefix is ambiguous with --no-verbose or
  // --no-verify-signatures, except in git am. No deny rule catches one.
  const NO_VERIFY_SPELLINGS = {
    push: ["--no-verify", "--no-verif", "--no-veri"],
    commit: ["--no-verify", "--no-verif", "--no-veri"],
    rebase: ["--no-verify", "--no-verif", "--no-veri"],
    merge: ["--no-verify"],
    pull: ["--no-verify"],
    am: ["--no-verify", "--no-verif", "--no-veri", "--no-ver", "--no-ve", "--no-v"],
  };
  const noVerifyCommands = Object.entries(NO_VERIFY_SPELLINGS).flatMap(([subcommand, spellings]) =>
    spellings.map((spelling) => `git ${subcommand} ${spelling} x`),
  );

  it.each(noVerifyCommands)("allows %s", (command) => {
    expect(ompYoloOutcome(KIT_RULES, command)).toBe("allow");
  });

  // git commit and git am read -n as --no-verify, also inside a short-option
  // cluster. These are their single-letter options.
  const SHORT_OPTIONS = {
    commit: "qvseaipnozFmcCtUSu",
    am: "in3qsukmcrCpS",
  };

  function clustersUpTo(alphabet: string, maxLength: number): Array<string> {
    const clusters: Array<string> = [];
    let previous = [""];
    for (let length = 1; length <= maxLength; length++) {
      previous = previous.flatMap((prefix) => [...alphabet].map((option) => prefix + option));
      clusters.push(...previous);
    }
    return clusters;
  }

  // A word before git, such as X=1 or a path, must not change the outcome.
  function clusterCommands(subcommand: string, cluster: string): Array<string> {
    return [
      `git ${subcommand} -${cluster} x`,
      `git ${subcommand} -q -${cluster} x`,
      `X=1 git ${subcommand} -${cluster} x`,
      `/usr/bin/git ${subcommand} -q -${cluster} x`,
    ];
  }

  // No deny rule may catch a git commit or git am short-option cluster. Two
  // letters keep the run fast, because an allowed command is checked against
  // every rule.
  it.each(Object.entries(SHORT_OPTIONS))(
    "allows every git %s short-option cluster",
    (subcommand, options) => {
      const commands = clustersUpTo(options, 2).flatMap((cluster) =>
        clusterCommands(subcommand, cluster),
      );
      expect(commands.filter((command) => ompYoloOutcome(KIT_RULES, command) !== "allow")).toEqual(
        [],
      );
    },
  );

  // omp returns its bare critical override before an allow rule, and yolo
  // ignores that override. Each of these commands is critical, so only a deny
  // rule stops it.
  it("denies every corpus command that omp's critical check flags", () => {
    const critical = [...DENIED, ...ALLOWED].filter(isOmpCritical);
    expect(critical.length).toBeGreaterThan(5);
    expect(critical.filter((command) => ompApproval(KIT_RULES, command) !== "deny")).toEqual([]);
  });

  it("models the 19.2.1 order: a prompt rule on a critical command forces a prompt", () => {
    const promptOnly: Array<OmpBashRule> = [{ match: "rm *", approval: "prompt" }];
    expect(ompYoloOutcome(promptOnly, "rm -rf /home/docks/projects/cache")).toBe("prompt");
    expect(ompYoloOutcome(promptOnly, "rm -rf build")).toBe("prompt");
    // The critical check still replaces an allow, and nothing replaces no match.
    expect(ompYoloOutcome([{ match: "rm *", approval: "allow" }], "rm -rf /")).toBe("allow");
    expect(ompYoloOutcome([], "shutdown -h now")).toBe("allow");
  });

  it("lets a deny in any segment win over an earlier prompt rule", () => {
    const rules: Array<OmpBashRule> = [
      { match: "echo *", approval: "prompt" },
      { match: "git push *", approval: "deny" },
    ];
    expect(ompApproval(rules, "echo a; git push origin main")).toBe("deny");
    expect(ompApproval(rules, "echo a && echo b")).toBe("prompt");
  });

  it("matches a restriction after leading environment assignments", () => {
    const rules: Array<OmpBashRule> = [{ match: "git push *", approval: "deny" }];
    expect(ompApproval(rules, "GIT_TRACE=1 git push origin main")).toBe("deny");
    expect(ompApproval(rules, "A[0]=1 B+=2 git push origin main")).toBe("deny");
    // An allow rule never strips an assignment: the kit sets no bash.allowedEnvVars.
    expect(ompApproval([{ match: "git status", approval: "allow" }], "FOO=1 git status")).toBe(
      undefined,
    );
  });

  // omp 19.2.1 `bashApprovalRuleMatches`: an allow rule vouches for a command
  // with leading assignments only when the rule itself starts with one, because
  // the kit sets no `bash.allowedEnvVars` and no per-rule `env` list that omp
  // could strip first. omp trims the rule text when it loads the rule.
  it("keeps a broad allow rule from a command with leading assignments", () => {
    expect(
      ompApproval([{ match: "* git status", approval: "allow" }], "MODE=demo git status"),
    ).toBe(undefined);
    expect(
      ompApproval([{ match: "MODE=* git status", approval: "allow" }], "MODE=demo git status"),
    ).toBe("allow");
    expect(
      ompApproval([{ match: "  MODE=* git status", approval: "allow" }], "MODE=demo git status"),
    ).toBe("allow");
  });

  // omp 19.2.1 `BASH_APPROVAL_REINTERPRETED_ARGUMENT_RE`: a short-option group
  // such as `-la` ends at a space, so a later word that ends in `c` or `e` does
  // not read as `-c` or `-e`.
  it("reads a short-option group as one word in the reinterpreted-argument check", () => {
    const rules: Array<OmpBashRule> = [{ match: "grep *", approval: "allow" }];
    expect(ompApproval(rules, "grep -la spec 'a;b'")).toBe("allow");
    expect(ompApproval([{ match: "sh *", approval: "allow" }], "sh -c 'a;b'")).toBe(undefined);
  });

  // A subagent rejects every prompt, so the kit ships none. First match wins,
  // and every deny precedes every allow, so no kit allow shadows a deny.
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

  const byApproval = (approval: OmpApproval): Array<OmpBashRule> =>
    KIT_RULES.filter((rule) => rule.approval === approval);

  /** The merged config.yml text; a refused merge fails the case. */
  const merge = (sot: string, deployed: string): string =>
    Result.getOrThrow(mergeOmpConfig(sot, deployed));

  it("deploys the kit rules unchanged into a config without bash.patterns", () => {
    expect(bashPatterns(merge(SOT_TEXT, "userOnly: true\n"))).toEqual(KIT_RULES);
  });

  it("puts user denies and prompts ahead of every kit allow, and user allows ahead of kit allows", () => {
    const merged = merge(SOT_TEXT, userRules);
    const rules = bashPatterns(merged);

    expect(rules).toEqual([
      ...byApproval("deny"),
      { match: "git clean *", approval: "deny" },
      { match: "trash *", approval: "prompt" },
      { match: "curl *", approval: "prompt" },
      { match: "rm -rf build", approval: "allow" },
      ...byApproval("allow"),
    ]);
    expect(parse(merged)).toHaveProperty(["bash", "allowCompoundCommands"], false);
    // A user prompt tightens a kit allow; a user allow cannot loosen a kit rule.
    expect(ompYoloOutcome(rules, "trash build")).toBe("prompt");
    expect(ompYoloOutcome(rules, "rm -rf build")).toBe("deny");
    expect(ompYoloOutcome(rules, "curl https://example.com")).toBe("prompt");
  });

  // A user deny and a user prompt can share a match. The deny moves first on
  // the next sync, also when the deployed file lists the prompt first.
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
    expect(ompApproval(bashPatterns(shadowed), "git clean -x -f")).toBe("prompt");

    const rules = bashPatterns(merge(SOT_TEXT, shadowed));

    expect(ompYoloOutcome(rules, "git clean -x -f")).toBe("deny");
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
});
