/**
 * Conditions of the kit's omp trigger rules, checked by the ported omp
 * matcher in `../lib/ompTriggerRules`. `../lib/ompTriggerCases` gives each
 * rule wrong forms, which must fire, and correct forms, which must stay
 * quiet. Every shell row runs through the bash tool and through eval `sh()`
 * code in Python and in JavaScript, because eval runs shell commands too
 * (`cli/docs/command-guards.md`). Every row runs in the compact and the
 * spaced JSON layout, and some rows use the pretty layout. A correct form
 * must also stay quiet on each partial buffer, because omp tests the buffer
 * after each streamed delta.
 *
 * Two guards keep the conditions from freezing omp, which tests every
 * condition on the whole buffer at each delta, on its main thread (plan
 * DocksDocks/public#187). The shape case here rejects a condition that does
 * not start with the forward key prefix or that has a `|` outside every group;
 * it cannot prove linear time. The backstop, `ompTriggerBackstop.test.ts`,
 * tests the measured input families for linear time. A condition can still
 * backtrack on a run that no generator holds, so a new condition needs a new
 * family when its shape is new.
 */
import { basename } from "node:path";
import { describe, expect, it } from "vitest";

import { payloadPaths } from "../../src/payload";
import {
  TRIGGER_RULE_NAMES,
  UNROLLED_KEY_PREFIX,
  conditionShapeFaults,
  kitTriggerRule,
  ruleTriggers,
  ruleTriggersWhileStreaming,
  toolArgumentText,
  type TriggerToolCall,
} from "../lib/ompTriggerRules";
import { CASES, shellCalls } from "../lib/ompTriggerCases";

interface Row {
  readonly title: string;
  readonly call: TriggerToolCall;
}

/** The rows of one call: its own layout, or else the compact and the spaced layouts. */
function layoutRows(call: TriggerToolCall): Array<Row> {
  const calls =
    call.layout === undefined
      ? (["compact", "spaced"] as const).map((layout): TriggerToolCall => ({ ...call, layout }))
      : [call];
  return calls.map((each) => ({ title: toolArgumentText(each), call: each }));
}

it("lists every rule file of the kit plugin", () => {
  const files = payloadPaths("SoT/.omp/plugin/rules/").map((path) => basename(path, ".md"));
  expect([...TRIGGER_RULE_NAMES].sort()).toEqual([...files].sort());
});

it("starts each condition at the forward key prefix, with no | outside every group", () => {
  const faults = TRIGGER_RULE_NAMES.flatMap((name) =>
    kitTriggerRule(name).conditionSources.flatMap((source, index) => {
      const conditionFaults = conditionShapeFaults(source);
      return conditionFaults.length === 0
        ? []
        : [`${name}.md#${index}: ${conditionFaults.join("; ")}`];
    }),
  );
  expect(faults).toEqual([]);
});

describe("conditionShapeFaults", () => {
  it("rejects a | outside every group, because its next alternative needs no key prefix", () => {
    expect(conditionShapeFaults(`${UNROLLED_KEY_PREFIX}foo|bar`)).toEqual([
      expect.stringMatching(/has a "\|" outside every group/u),
    ]);
  });

  it("accepts a | inside a group or a character class", () => {
    expect(conditionShapeFaults(`${UNROLLED_KEY_PREFIX}(?:foo|bar)[|]`)).toEqual([]);
  });

  it("rejects a leading unbounded lookbehind, the form that froze omp, because it does not start at the key", () => {
    const leadingLookbehind = String.raw`(?<="(?:command|code)"\s*:\s*"(?:\\.|[^"\\])*)rm\b`;
    expect(conditionShapeFaults(leadingLookbehind)).toEqual([
      "does not start with the forward key prefix",
    ]);
  });
});

describe.each(TRIGGER_RULE_NAMES)("omp trigger rule %s", (name) => {
  const rule = kitTriggerRule(name);
  const cases = CASES[name];
  const wrongRows = [...cases.wrong.flatMap(shellCalls), ...(cases.wrongCalls ?? [])].flatMap(
    layoutRows,
  );
  const correctRows = [...cases.correct.flatMap(shellCalls), ...(cases.correctCalls ?? [])].flatMap(
    layoutRows,
  );

  it("watches only the bash and eval tools, never prose or thinking", () => {
    expect(rule.scope.everyTool).toBe(false);
    expect([...rule.scope.tools].sort()).toEqual(["bash", "eval"]);
    expect(rule.scope.prose).toBe(false);
    expect(rule.scope.thinking).toBe(false);
  });

  it("fires again on each later wrong form, with repeatMode always", () => {
    expect(rule.repeatMode).toBe("always");
  });

  it("has a wrong row that fires each condition", () => {
    const texts = wrongRows.map((row) => toolArgumentText(row.call));
    const unfired = rule.conditions.flatMap((condition, index) =>
      texts.some((text) => condition.test(text)) ? [] : [`${index}: ${condition.source}`],
    );
    expect(unfired).toEqual([]);
  });

  it.each(wrongRows)("fires on $title", ({ call }) => {
    expect(ruleTriggers(rule, call)).toBe(true);
  });

  it.each(correctRows)("stays quiet on $title", ({ call }) => {
    expect(ruleTriggers(rule, call)).toBe(false);
    expect(ruleTriggersWhileStreaming(rule, call)).toBe(false);
  });
});

describe("consolidated stateless trigger conditions", () => {
  it("keeps literal-paths as one consolidated condition matching all four forms", () => {
    const rule = kitTriggerRule("literal-paths");
    expect(rule.conditions).toHaveLength(1);
    for (const command of ["cd ~/x", "ls $HOME", "ls ${HOME}/x", "export HOME=/tmp/x"]) {
      expect(ruleTriggers(rule, { tool: "bash", command }), command).toBe(true);
    }
  });

  it("consolidates stateless eval deletion APIs in file-removal", () => {
    const rule = kitTriggerRule("file-removal");
    expect(rule.conditions).toHaveLength(6);
    for (const code of [
      "os.remove(p)",
      "shutil.rmtree(p)",
      "Path(p).unlink()",
      "fs.promises.rm(p)",
      "rmSync(p)",
      "rm(p)",
    ]) {
      expect(ruleTriggers(rule, { tool: "eval", language: "js", code }), code).toBe(true);
    }
  });

  it("consolidates stateless global installs and docker cleanup in temp-and-background", () => {
    const rule = kitTriggerRule("temp-and-background");
    expect(rule.conditions).toHaveLength(10);
    for (const command of [
      "npm -g i x",
      "bun -g add x",
      "pnpm --global install x",
      "yarn global add x",
      "pipx install ruff",
      "cargo install ripgrep",
      "go install example.com/x@latest",
      "gem install rails",
      "uv tool install ruff",
      "docker system prune",
      "docker volume rm v",
      "docker image prune",
      "docker rmi img",
      "docker builder prune",
      "docker buildx prune",
    ]) {
      expect(ruleTriggers(rule, { tool: "bash", command }), command).toBe(true);
    }
  });

  it("keeps compliant worktree-location paths quiet even while streaming", () => {
    const rule = kitTriggerRule("worktree-location");
    for (const command of [
      "git worktree add /home/user/.local/share/agent-worktrees/repo/wt",
      "git worktree add -b feat /home/user/.local/share/agent-worktrees/repo/wt main",
      'git -C /repo worktree add --detach "/var/data/agent-worktrees/repo/wt" HEAD',
    ]) {
      for (const call of shellCalls(command)) {
        expect(ruleTriggers(rule, call), command).toBe(false);
        expect(ruleTriggersWhileStreaming(rule, call), command).toBe(false);
      }
    }
  });
});
