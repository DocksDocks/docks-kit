/**
 * Approval oracle for the kit's omp `bash.patterns`, ported from
 * `@oh-my-pi/pi-coding-agent` 19.2.1 rather than guessed: `src/tools/bash.ts`
 * (`bashApprovalPatternToRegExp`, `bashCommandSegments`,
 * `bashApprovalRuleMatches`, `findNonCompoundBashRestrictionRule`,
 * `findBashApprovalPatternRule`, `hasBashApprovalShellControl`,
 * `CRITICAL_BASH_PATTERNS`, `BashTool.approval`) and `src/tools/shell-tokenize.ts`
 * (`tokenizeShellSegments`, `isShellEnvironmentAssignment`), plus the yolo
 * resolver of `src/tools/approval.ts`. The upstream doc `omp://approval-mode.md`
 * still describes the order of omp 18; the code is what runs.
 *
 * - Whitespace runs in the rule and the command collapse to one space.
 * - `*` matches any text, spaces included. No escape spells a literal `*`.
 *   The match is anchored and case-sensitive.
 * - A segment is the words between `;`, `&`, `|`, `(`, `)`, or a newline, with
 *   quotes and escapes removed, joined by one space. A segment that starts
 *   with `NAME=value` words also matches without them.
 * - A command without shell control takes the first rule that matches. A deny
 *   or prompt rule matches the whole command or any one segment; an allow rule
 *   matches only the whole command.
 * - A command with shell control, such as `;`, `|`, `$`, or a redirection,
 *   never matches an allow rule. A deny that matches only the whole command
 *   wins first; next, each segment takes its first matching deny or prompt
 *   rule, and a deny chosen for one segment wins over a prompt chosen for
 *   another segment.
 * - Order: deny, then prompt, then the critical patterns, then allow. A
 *   critical command gets a bare safety override, which replaces only an
 *   allow or no match. In `yolo` mode, omp ignores a bare override, so that
 *   command runs. A prompt rule on a critical command still asks.
 *
 * The port covers the default `bash.allowCompoundCommands: false` path. It
 * leaves out these parts, because the kit does not turn them on or reads one
 * flat rule list:
 *
 * - the interceptor deny at the start of `BashTool.approval`
 *   (`bashInterceptor.enabled`, default `false`);
 * - the `tools.restrictedFolders` prompt (default empty);
 * - the allow-rule stripping of `bash.allowedEnvVars` and of a per-rule `env`
 *   (the kit sets neither; default `[]`);
 * - the separate operator layer of `Settings.grantAuthority()`.
 */

export type OmpApproval = "allow" | "prompt" | "deny";
type Restriction = Exclude<OmpApproval, "allow">;

interface CompiledRestriction {
  readonly approval: Restriction;
  readonly regex: RegExp;
}

export interface OmpBashRule {
  readonly match: string;
  readonly approval: OmpApproval;
}

function isApproval(value: unknown): value is OmpApproval {
  return value === "allow" || value === "prompt" || value === "deny";
}

/**
 * The `bash.patterns` list of a parsed omp `config.yml`, in order. Throws on a
 * config without the list and on an entry without a string `match` and a known
 * `approval`. The caller parses the YAML, so this module needs no YAML package.
 */
export function kitBashRules(config: unknown): Array<OmpBashRule> {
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

const SHELL_CONTROL = /[\n\r;&|<>`$()]/u;
const REINTERPRETED_ARGUMENT = /(?:^|[ \t])(?:-[^- \t]*[ce]|--(?:command|eval))(?:[= \t]|$)/u;

function normalizePatternText(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

function patternRegExp(normalized: string): RegExp {
  const escaped = normalized
    .split("*")
    .map((part) => part.replace(/[\\^$+?.()|[\]{}]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`, "u");
}

/** `tokenizeShellSegments`: the quote-stripped words of each segment. */
function segmentWords(command: string): Array<Array<string>> {
  const segments: Array<Array<string>> = [];
  let words: Array<string> = [];
  let word = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      const next = command[i + 1];
      if (ch === "\\" && next !== undefined && '"\\$`'.includes(next)) {
        word += next;
        i++;
      } else if (ch === '"') quote = undefined;
      else word += ch;
      continue;
    }
    if (" \t\n;&|()".includes(ch)) {
      if (word.length > 0) words.push(word);
      word = "";
      if (ch !== " " && ch !== "\t" && words.length > 0) {
        segments.push(words);
        words = [];
      }
      continue;
    }
    const next = command[i + 1];
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" && next !== undefined) {
      word += next;
      i++;
    } else word += ch;
  }
  if (word.length > 0) words.push(word);
  if (words.length > 0) segments.push(words);
  return segments;
}

/** `isShellEnvironmentAssignment` in omp 19.2.1 `src/tools/shell-tokenize.ts`. */
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/u;

/**
 * `bashCommandSegments`: each segment joined by one space, followed by the same
 * segment without its leading environment assignments when it has any.
 */
function commandSegments(command: string): Array<string> {
  const candidates: Array<string> = [];
  for (const words of segmentWords(command)) {
    candidates.push(words.join(" "));
    const firstCommand = words.findIndex((word) => !SHELL_ASSIGNMENT.test(word));
    if (firstCommand > 0) candidates.push(words.slice(firstCommand).join(" "));
  }
  return candidates;
}

/** `hasBashApprovalShellControl`: does the command hold shell syntax an allow rule must not vouch for? */
function hasShellControl(command: string): boolean {
  let quote: "'" | '"' | undefined;
  let reinterpretable = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else if (SHELL_CONTROL.test(ch)) reinterpretable = true;
      continue;
    }
    if (ch === "\\") {
      const escaped = command[i + 1];
      if (escaped !== undefined && SHELL_CONTROL.test(escaped)) reinterpretable = true;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "`" || ch === "$") return true;
      else if (SHELL_CONTROL.test(ch)) reinterpretable = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (SHELL_CONTROL.test(ch)) return true;
  }
  return reinterpretable && REINTERPRETED_ARGUMENT.test(command);
}

/** `findNonCompoundBashRestrictionRule`: the deny or prompt rule of a command with shell control. */
function restrictionRule(
  rules: ReadonlyArray<OmpBashRule>,
  whole: string,
  segments: ReadonlyArray<string>,
): Restriction | undefined {
  const restrictions: Array<CompiledRestriction> = [];
  for (const { match, approval } of rules) {
    if (approval !== "allow")
      restrictions.push({ approval, regex: patternRegExp(normalizePatternText(match)) });
  }
  const candidates = segments.map(normalizePatternText).filter(Boolean);
  let prompt: "prompt" | undefined;
  for (const { approval, regex } of restrictions) {
    if (!regex.test(whole) || candidates.some((text) => regex.test(text))) continue;
    if (approval === "deny") return approval;
    prompt = "prompt";
  }
  for (const text of candidates) {
    const first = restrictions.find(({ regex }) => regex.test(text));
    if (first?.approval === "deny") return first.approval;
    if (first) prompt = "prompt";
  }
  return prompt;
}

/**
 * `findBashApprovalPatternRule`: the approval of the rule that decides
 * `command`, or undefined when no rule matches and the approval mode decides
 * (the kit ships `yolo`). An allow rule never vouches for a command that starts
 * with an assignment unless the rule starts with one too: omp would strip only
 * the variables of `bash.allowedEnvVars` and of the rule's own `env` list, and
 * kit rules set neither. omp trims the rule text when it loads a rule
 * (`normalizeBashApprovalPattern`), so both checks read the trimmed text.
 */
export function ompApproval(
  rules: ReadonlyArray<OmpBashRule>,
  command: string,
): OmpApproval | undefined {
  const whole = normalizePatternText(command);
  if (whole.length === 0) return undefined;
  const segments = commandSegments(command);
  if (hasShellControl(command)) return restrictionRule(rules, whole, segments);
  const leadingAssignment = SHELL_ASSIGNMENT.test(command.trimStart());
  const rule = rules.find(({ match, approval }) => {
    const pattern = normalizePatternText(match);
    const regex = patternRegExp(pattern);
    if (approval === "allow")
      return (!leadingAssignment || SHELL_ASSIGNMENT.test(pattern)) && regex.test(whole);
    return regex.test(whole) || segments.some((segment) => regex.test(segment));
  });
  return rule?.approval;
}

/** `CRITICAL_BASH_PATTERNS` in omp 19.2.1 `src/tools/bash.ts`, verbatim (the same list as in omp 18). */
const CRITICAL_BASH_PATTERNS: ReadonlyArray<RegExp> = [
  /\brm\s+(?:-\S+\s+)*(?:-[a-z]*[rRfF][a-z]*|--recursive|--force)\s+(?:-\S+\s+)*\//i,
  /\brm\s+(?:-\S+\s+)*--no-preserve-root\b/i,
  /\bsudo\s+rm\b/i,
  /\bchmod\s+-R\s+[0-7]+\s+\//i,
  /\bchmod\s+-R\s+[ugoa+\-=rwxXst,]+\s+\//,
  /\bchown\s+-R\s+\S+\s+\//i,
  /:\(\)\s*\{\s*:\s*\|\s*:/i,
  />\s*\/dev\/sd[a-z]/i,
  /\bmkfs(\.|\b)/i,
  /\bdd\s+if=.+of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)(?:[\s;&|)<>]|$))/i,
  /\bshred\s+\/dev\//i,
  /\bcryptsetup\b/i,
  />\s*\/etc\/(?:passwd|shadow|sudoers)\b/i,
  /\btee\s+(?:-a\s+)?\/etc\/(?:passwd|shadow|sudoers)\b/i,
  /\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b/i,
  /(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget|fetch)\b/i,
  /\beval\s+["'`]?\$\(\s*(?:curl|wget|fetch)\b|\beval\s+`\s*(?:curl|wget|fetch)\b/i,
  /\bkill\s+-9\s+1\b/,
  /(?:^|[\s;&|(])(?:shutdown|poweroff|reboot|halt)(?:\s|$|[;|&])/i,
  /(?:^|[\s;&|(])init\s+0\b/i,
  /\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s/i,
];

/** Does omp's critical-command check flag `command`? */
export function isOmpCritical(command: string): boolean {
  return command !== "" && CRITICAL_BASH_PATTERNS.some((pattern) => pattern.test(command));
}

/**
 * What omp does with `command` under the kit's `tools.approvalMode: yolo` and no
 * `tools.approval.bash` policy: `BashTool.approval`, then the generic resolver.
 * `prompt` asks a person in the main session; a headless subagent rejects it.
 */
export function ompYoloOutcome(rules: ReadonlyArray<OmpBashRule>, command: string): OmpApproval {
  const approval = ompApproval(rules, command);
  if (approval === "deny" || approval === "prompt") return approval;
  // A bare override carries no policy, and yolo ignores it.
  if (isOmpCritical(command)) return "allow";
  return approval ?? "allow";
}
