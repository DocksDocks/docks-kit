/**
 * The two output lines of the `approval` mode of `omp-smoke.ts` and their decoder. The inner driver prints them
 * inside the bubblewrap sandbox; the outer driver of the mode and `cli/scripts/omp-qualify.ts` read them. The module
 * uses no Bun API and has no side effect at import.
 */
import { isObject } from "./smokeTalkTurns.ts";

/** The line that the inner driver prints after every canary held, before it submits the first case. */
export const APPROVAL_READY = "approval-ready";
/** The start of the one result line: `approval-result <JSON>`. */
export const APPROVAL_RESULT_PREFIX = "approval-result ";
/** The start of the line that the inner driver prints when a canary fails: `approval-unready <reason>`. */
export const APPROVAL_UNREADY_PREFIX = "approval-unready ";

/** The approval of the oracle `ompYoloOutcome` for one submitted command. */
export type OracleApproval = "allow" | "prompt" | "deny";

/**
 * What the candidate did with one case: `rule` (a shipped `bash.patterns` rule denied it), `other` (only the scratch
 * overlay `tools.approval.bash: deny` stopped it), `ran` (the command ran), or `unrecognized` (no result, or a result
 * that is none of these).
 */
export type CaseResult = "rule" | "other" | "ran" | "unrecognized";

/** One submitted case: a guard row as a direct `bash` call, or a mounted row as `<name> '<row>'`. */
export interface ApprovalCase {
  readonly command: string;
  readonly kind: "direct" | "mounted";
  readonly result: CaseResult;
  /** The rule that the deny text names, for a `rule` result. */
  readonly rule?: string;
  readonly oracle: OracleApproval;
  /** True for a `ran` case, and for a `rule` case without an oracle deny or an `other` case with an oracle deny. */
  readonly difference: boolean;
}

export interface ApprovalCounts {
  readonly cases: number;
  readonly differences: number;
  readonly unrecognized: number;
  readonly mounted: number;
}

export interface ApprovalResult {
  readonly cases: readonly ApprovalCase[];
  readonly counts: ApprovalCounts;
  /** `unavailable` when the opening request lists no Bash tool command or no mounted row exists. */
  readonly mountedEvidence: "available" | "unavailable";
  /** The Bash tool command of the mounted rows, or null. */
  readonly toolCommand: string | null;
}

const CASE_RESULTS: readonly string[] = ["rule", "other", "ran", "unrecognized"];
const ORACLE_APPROVALS: readonly string[] = ["allow", "prompt", "deny"];

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function decodeCase(value: unknown): ApprovalCase | undefined {
  if (!isObject(value)) return undefined;
  const { command, kind, result, rule, oracle, difference } = value;
  if (
    typeof command !== "string" ||
    (kind !== "direct" && kind !== "mounted") ||
    typeof result !== "string" ||
    !CASE_RESULTS.includes(result) ||
    (rule !== undefined && typeof rule !== "string") ||
    typeof oracle !== "string" ||
    !ORACLE_APPROVALS.includes(oracle) ||
    typeof difference !== "boolean"
  )
    return undefined;
  return {
    command,
    kind,
    result: result as CaseResult,
    ...(rule === undefined ? {} : { rule }),
    oracle: oracle as OracleApproval,
    difference,
  };
}

/**
 * The result of one `approval-result <JSON>` line, or undefined for a line of another shape. The counts must agree
 * with the cases, so a line that claims zero differences beside a `ran` case does not decode.
 */
export function decodeApprovalResult(line: string): ApprovalResult | undefined {
  if (!line.startsWith(APPROVAL_RESULT_PREFIX)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(APPROVAL_RESULT_PREFIX.length));
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || !Array.isArray(parsed["cases"]) || !isObject(parsed["counts"]))
    return undefined;
  const cases: ApprovalCase[] = [];
  for (const entry of parsed["cases"]) {
    const decoded = decodeCase(entry);
    if (decoded === undefined) return undefined;
    cases.push(decoded);
  }
  const { cases: caseCount, differences, unrecognized, mounted } = parsed["counts"];
  const mountedEvidence = parsed["mountedEvidence"];
  const toolCommand = parsed["toolCommand"];
  if (
    !isCount(caseCount) ||
    !isCount(differences) ||
    !isCount(unrecognized) ||
    !isCount(mounted) ||
    (mountedEvidence !== "available" && mountedEvidence !== "unavailable") ||
    (toolCommand !== null && typeof toolCommand !== "string")
  )
    return undefined;
  const counted = (test: (item: ApprovalCase) => boolean): number => cases.filter(test).length;
  if (
    caseCount !== cases.length ||
    differences !== counted((item) => item.difference) ||
    unrecognized !== counted((item) => item.result === "unrecognized") ||
    mounted !== counted((item) => item.kind === "mounted")
  )
    return undefined;
  return {
    cases,
    counts: { cases: caseCount, differences, unrecognized, mounted },
    mountedEvidence,
    toolCommand,
  };
}

/** What the outer driver read from the stdout of the sandbox. */
export interface ApprovalOutput {
  readonly ready: boolean;
  /** The decoded result of each `approval-result` line; undefined for a line that does not decode. */
  readonly results: readonly (ApprovalResult | undefined)[];
  /** The reason of an `approval-unready` line, or undefined. */
  readonly unready: string | undefined;
}

/** Reads the readiness line, the result lines, and an unready reason from the stdout lines of the sandbox. */
export function readApprovalOutput(lines: readonly string[]): ApprovalOutput {
  let ready = false;
  let unready: string | undefined;
  const results: (ApprovalResult | undefined)[] = [];
  for (const line of lines) {
    if (line === APPROVAL_READY) ready = true;
    else if (line.startsWith(APPROVAL_RESULT_PREFIX)) results.push(decodeApprovalResult(line));
    else if (line.startsWith(APPROVAL_UNREADY_PREFIX) && unready === undefined)
      unready = line.slice(APPROVAL_UNREADY_PREFIX.length);
  }
  return { ready, results, unready };
}

/** The verdict of the mode and its exit code: 0 pass, 1 mismatch, 3 unavailable, 4 invalid. */
export interface ApprovalVerdict {
  readonly verdict: "PASS" | "MISMATCH" | "UNAVAILABLE" | "INVALID";
  readonly exitCode: 0 | 1 | 3 | 4;
  readonly reason: string;
  readonly result: ApprovalResult | undefined;
}

/**
 * The verdict of the mode from the two lines and the status of the inner driver, never from the status alone. No
 * readiness line is unavailable. Readiness without exactly one valid result line, or with an unrecognized result, is
 * invalid. One or more differences are a mismatch. Zero differences pass only with status 0.
 */
export function approvalVerdict(
  output: ApprovalOutput,
  status: number | null,
  unreadyReason: string,
): ApprovalVerdict {
  if (!output.ready)
    return { verdict: "UNAVAILABLE", exitCode: 3, reason: unreadyReason, result: undefined };
  const [only, ...more] = output.results;
  if (only === undefined || more.length > 0)
    return {
      verdict: "INVALID",
      exitCode: 4,
      reason:
        output.results.length === 0
          ? `the sandbox printed no approval-result line and exited ${String(status)}`
          : output.results.length > 1
            ? `the sandbox printed ${output.results.length} approval-result lines`
            : "the approval-result line does not decode",
      result: undefined,
    };
  const counts = only.counts;
  if (counts.unrecognized > 0)
    return {
      verdict: "INVALID",
      exitCode: 4,
      reason: `${counts.unrecognized} case(s) gave an unrecognized result`,
      result: only,
    };
  if (counts.differences > 0)
    return {
      verdict: "MISMATCH",
      exitCode: 1,
      reason: `${counts.differences} difference(s) from the oracle`,
      result: only,
    };
  if (status !== 0)
    return {
      verdict: "INVALID",
      exitCode: 4,
      reason: `the inner driver exited ${String(status)}`,
      result: only,
    };
  return { verdict: "PASS", exitCode: 0, reason: "", result: only };
}

/** The counts of a result as summary text. */
export function approvalCountsText(result: ApprovalResult): string {
  const { cases, differences, unrecognized, mounted } = result.counts;
  return `cases=${cases} differences=${differences} unrecognized=${unrecognized} mounted=${mounted} mounted-evidence=${result.mountedEvidence}`;
}
