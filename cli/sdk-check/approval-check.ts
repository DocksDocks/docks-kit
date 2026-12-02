/**
 * `bun cli/sdk-check/approval-check.ts`: evaluates each case of `approval-cases.ts` with the bash
 * approval of the pinned omp SDK and compares the result with the recorded expectation, so no port
 * of the omp approval code exists in this repository.
 *
 * For each case, the check makes a `Settings.isolated` with the rules and the settings of the case
 * (the `kit` rules are the `bash.patterns` of `SoT/.omp/config.yml`) and fixes the shell to
 * `/bin/bash`. It then reads two results:
 *
 * 1. the tool-level decision of `BashTool.approval`: `deny <rule>`, `prompt <rule>`, `allow`,
 *    `critical`, or the text that the SDK gives, such as `exec`;
 * 2. the policy of `resolveApproval` in the `yolo` approval mode: `allow`, `prompt`, or `deny`.
 *
 * It prints `approval: <n> cases, 0 differences`, or each differing case with both decisions and a
 * count line, and exits 1 on a difference.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { APPROVAL_CASES, type ApprovalCase, type BashRule, type Policy } from "./approval-cases.ts";

const SOT_CONFIG = resolve(import.meta.dirname, "../../SoT/.omp/config.yml");
const DENY_PREFIX = "Blocked by bash pattern: ";
const PROMPT_PREFIX = "Prompt required by bash pattern: ";

/** The decision and the yolo policy that the SDK gives one case. */
interface Outcome {
  readonly decision: string;
  readonly yolo: Policy | string;
}

// The fields of a parsed YAML value; `Object` gives no fields for a missing section.
const fields = (value: unknown): Readonly<Record<string, unknown>> => Object(value);

/** The `bash.patterns` rules of the config text `text`. */
function bashPatterns(text: string): ReadonlyArray<BashRule> {
  const patterns = fields(fields(Bun.YAML.parse(text)).bash).patterns;
  if (!Array.isArray(patterns)) throw new Error("config.yml declares no bash.patterns list");
  return patterns.map((rule: unknown) => {
    const { match, approval } = fields(rule);
    if (
      typeof match !== "string" ||
      (approval !== "allow" && approval !== "deny" && approval !== "prompt")
    ) {
      throw new Error(`malformed bash.patterns entry: ${JSON.stringify(rule)}`);
    }
    return { match, approval };
  });
}

/**
 * The bash tool of a session with `settings`. The approval reads only the settings of its session,
 * so the session holds only those; the cast stands for the rest of a live session.
 */
function bashTool(settings: Settings): BashTool {
  return new BashTool({ settings } as unknown as ToolSession);
}

/** The text form of a tool-level decision of `BashTool.approval`. */
function decisionText(decision: unknown): string {
  if (typeof decision === "string") return decision;
  const { tier, policy, reason } = fields(decision);
  if (policy === "deny" && typeof reason === "string" && reason.startsWith(DENY_PREFIX)) {
    return `deny ${reason.slice(DENY_PREFIX.length)}`;
  }
  if (policy === "prompt" && typeof reason === "string" && reason.startsWith(PROMPT_PREFIX)) {
    return `prompt ${reason.slice(PROMPT_PREFIX.length)}`;
  }
  if (tier === "write" && policy === "allow" && reason === undefined) return "allow";
  if (policy === undefined && reason === "Critical pattern detected") return "critical";
  return `unknown ${JSON.stringify(decision)}`;
}

/** The rules of a case: `kit` and each kit group expand to the kit rules of that kind. */
function caseRules(
  rules: ApprovalCase["rules"],
  kitRules: ReadonlyArray<BashRule>,
): ReadonlyArray<BashRule> {
  if (rules === "kit") return kitRules;
  return rules.flatMap((rule) => {
    if (rule === "kit denies") return kitRules.filter(({ approval }) => approval === "deny");
    if (rule === "kit allows") return kitRules.filter(({ approval }) => approval === "allow");
    return [rule];
  });
}

/** The SDK outcome of one case; `kitRules` are the `bash.patterns` of `SoT/.omp/config.yml`. */
function evaluate(testCase: ApprovalCase, kitRules: ReadonlyArray<BashRule>): Outcome {
  const rules = caseRules(testCase.rules, kitRules);
  const settings = Settings.isolated({ ...testCase.settings, "bash.patterns": rules });
  // A fixed shell gives each host the same result.
  settings.getShellConfig = () => ({
    shell: "/bin/bash",
    args: ["-c"],
    env: {},
    prefix: undefined,
  });
  const tool = bashTool(settings);
  const args = { command: testCase.command };
  const approval = tool.approval;
  if (typeof approval !== "function") throw new Error("the SDK bash approval is not a function");
  return {
    decision: decisionText(approval(args)),
    yolo: resolveApproval(tool, args, "yolo").policy,
  };
}

/** Each case whose SDK outcome differs from its expectation, with both outcomes. */
function differences(
  cases: ReadonlyArray<ApprovalCase>,
  kitRules: ReadonlyArray<BashRule>,
): ReadonlyArray<{ readonly testCase: ApprovalCase; readonly actual: Outcome }> {
  return cases.flatMap((testCase) => {
    const actual = evaluate(testCase, kitRules);
    return actual.decision === testCase.decision && actual.yolo === testCase.yolo
      ? []
      : [{ testCase, actual }];
  });
}

if (import.meta.main) {
  const kitRules = bashPatterns(readFileSync(SOT_CONFIG, "utf8"));
  const found = differences(APPROVAL_CASES, kitRules);
  for (const { testCase, actual } of found) {
    const rules = testCase.rules === "kit" ? "kit rules" : JSON.stringify(testCase.rules);
    console.log(
      `approval: ${JSON.stringify(testCase.command)} (${rules}): ` +
        `expected ${testCase.decision} / yolo ${testCase.yolo}, ` +
        `the SDK gives ${actual.decision} / yolo ${actual.yolo}`,
    );
  }
  console.log(`approval: ${APPROVAL_CASES.length} cases, ${found.length} differences`);
  if (found.length > 0) process.exit(1);
}
