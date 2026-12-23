import { isAbsolute, resolve } from "node:path";

export const TRIGGER =
  /worktree|compose|docker|scratch|mktemp|nohup|setsid|disown|(?:(?<![&<>])|(?<!\\)(?:\\\\)*\\&)&(?![&>])|tmux|screen|ngrok|cloudflared|port-forward|ssh|cluster|minikube|multipass|limactl|machine|colima|crontab|\bat\b|systemctl|systemd-run|launchctl|install|(?:^|[\s'"])-g(?![\w-])|global|branches|branch|vercel|netlify|wrangler|fly|fork|codespace|stash/;

export const QUOTED_OR_ESCAPED = /['"\\]/;

export const ROOT_SCOPE = "0";
const MAX_NESTING_DEPTH = 64;

export class ShellNestingLimitError extends Error {
  constructor() {
    super("Command nesting exceeds guard parser limit.");
    this.name = "ShellNestingLimitError";
  }
}

export const UNRESOLVED = /[$`*]/;
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const REDIRECT_OPERATOR = /^(?:\d+|&)?(?:<<<|<<-?|>>|>&|<&|>\||<>|>|<)$/;
export const ATTACHED_REDIRECT = /^(?:\d+|&)?[<>]/;
export const STDERR_REDIRECT = /^2(?:>&(?:\d+|-)|>>?[^<>]*)$/;
export const SHORT_CLUSTER_WITH_D = /^-[A-Za-z]*d[A-Za-z]*$/;
export const MKTEMP_LONG_OPTIONS: ReadonlyArray<string> = [
  "--directory",
  "--dry-run",
  "--quiet",
  "--suffix",
  "--tmpdir",
  "--help",
  "--version",
];
export const CONTAINER_ID = /^[0-9a-f]{64}$/;
const SAFE_WORD = /^[A-Za-z0-9_/.:@%+=,-]+$/;
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  "{",
  "}",
  "!",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "time",
]);
const COMPOUND_WORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "select",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "function",
  "coproc",
]);
const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

const GIT_VALUE_OPTIONS: Record<string, true> = { "-C": true, "-c": true };
export const WORKTREE_VALUE_OPTIONS: Record<string, true> = {
  "-b": true,
  "-B": true,
  "--reason": true,
};
const DOCKER_CONNECTION_VALUE_OPTIONS: Record<string, string> = {
  "-c": "--context",
  "--context": "--context",
  "-H": "--host",
  "--host": "--host",
  "--config": "--config",
  "--tlscacert": "--tlscacert",
  "--tlscert": "--tlscert",
  "--tlskey": "--tlskey",
};
const DOCKER_CONNECTION_FLAGS: Record<string, true> = { "--tls": true, "--tlsverify": true };
const DOCKER_LOG_LEVEL_OPTIONS: Record<string, true> = { "-l": true, "--log-level": true };
const DOCKER_ENVIRONMENT: Record<string, true> = {
  DOCKER_HOST: true,
  DOCKER_CONTEXT: true,
  DOCKER_CONFIG: true,
  DOCKER_TLS_VERIFY: true,
  DOCKER_CERT_PATH: true,
};
export const DECLARATION_COMMANDS: Record<string, true> = {
  declare: true,
  typeset: true,
  local: true,
  readonly: true,
};
export const SHELL_CODE_COMMANDS: Record<string, true> = { eval: true, source: true, ".": true };
export const COMPOSE_VALUE_OPTIONS: Record<string, true> = {
  "-f": true,
  "--file": true,
  "-p": true,
  "--project-name": true,
  "--project-directory": true,
  "--env-file": true,
  "--profile": true,
  "--ansi": true,
  "--progress": true,
};
const SSH_VALUE_FLAGS = "BbcDEeFIiJLlmOoPpQRSWw";
export const STASH_WITHOUT_ENTRY: Record<string, true> = {
  list: true,
  show: true,
  pop: true,
  apply: true,
  drop: true,
  clear: true,
  branch: true,
};

export interface DockerTarget {
  environment: Record<string, string>;
  options: Array<string>;
}

interface ShellSegment {
  words: Array<string>;
  background: boolean;
}

type Separator = ";" | "&&" | "||" | "|" | "&";

export interface ScopedSegment extends ShellSegment {
  scope: string;
  setupKnown: boolean;
  heredocs?: Array<string>;
  pipeOut?: boolean;
}

interface ShellToken {
  text: string;
  quoted: boolean;
  firstQuotedAt: number;
  lastUnquoted: number;
}

export function commandBaseName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? word).replace(/\.exe$/i, "");
}

export function matchesTrigger(command: string): boolean {
  return TRIGGER.test(command) || QUOTED_OR_ESCAPED.test(command);
}

export function splitShellSegments(command: string): Array<ShellSegment> {
  return scopedSegments(command, ROOT_SCOPE).map(({ words, background }) => ({
    words,
    background,
  }));
}

export function scopedSegments(
  command: string,
  rootScope: string,
  nestingDepth = 0,
  inArithmetic = false,
): Array<ScopedSegment> {
  if (nestingDepth > MAX_NESTING_DEPTH) throw new ShellNestingLimitError();
  const segments: Array<ScopedSegment> = [];
  const nested: Array<ScopedSegment> = [];
  const ownSegments: Array<ScopedSegment> = [];
  const separators = new Set<Separator>();
  const heredocs: Array<{
    delimiter: string;
    strip: boolean;
    quoted: boolean;
    bodies: Array<string>;
  }> = [];
  const scopes = [rootScope];
  const arithStack: Array<number> = inArithmetic ? [0] : [];
  let childScopes = 0;
  let words: Array<string> = [];
  let currentHeredocBodies: Array<string> = [];
  let token: ShellToken | undefined;
  let heredocOperator: boolean | undefined;
  const pendingSeparators = new Set<Separator>();
  let skipsCommands = false;

  const currentScope = (): string => scopes.at(-1) ?? rootScope;
  const childScope = (): string => `${currentScope()}/${childScopes++}`;
  const startToken = (): ShellToken =>
    (token ??= { text: "", quoted: false, firstQuotedAt: -1, lastUnquoted: -1 });
  const markQuoted = (current: ShellToken): void => {
    if (!current.quoted) {
      current.quoted = true;
      current.firstQuotedAt = current.text.length;
    }
  };
  const finishWord = (): void => {
    if (token === undefined) return;
    const { text: word, quoted, firstQuotedAt } = token;
    token = undefined;
    if (heredocOperator !== undefined) {
      heredocs.push({
        delimiter: word,
        strip: heredocOperator,
        quoted,
        bodies: currentHeredocBodies,
      });
      heredocOperator = undefined;
    } else if (arithStack.length === 0) {
      const match = /^(\d*<<)(-?)(.*)$/.exec(word);
      if (match !== null) {
        const baseOpLen = (match[1] ?? "").length;
        const opUnquoted = firstQuotedAt === -1 || firstQuotedAt >= baseOpLen;
        const isHereString =
          match[2] === "" &&
          (match[3] ?? "").startsWith("<") &&
          (firstQuotedAt === -1 || firstQuotedAt > baseOpLen);
        if (opUnquoted && !isHereString) {
          const dashUnquoted =
            match[2] === "-" && (firstQuotedAt === -1 || firstQuotedAt > baseOpLen);
          const strip = dashUnquoted;
          const delimiter = dashUnquoted ? (match[3] ?? "") : `${match[2] ?? ""}${match[3] ?? ""}`;
          if (delimiter === "" && !quoted) heredocOperator = strip;
          else heredocs.push({ delimiter, strip, quoted, bodies: currentHeredocBodies });
        }
      }
    }
    words.push(word);
  };

  const finishSegment = (ending: Separator | undefined): void => {
    finishWord();
    segments.push(...nested.splice(0));
    if (words.length > 0) {
      for (const separator of pendingSeparators) separators.add(separator);
      pendingSeparators.clear();
      if (changesControlFlow(words)) skipsCommands = true;
      const segment: ScopedSegment = {
        words,
        background: ending === "&",
        scope: currentScope(),
        setupKnown: true,
        heredocs: currentHeredocBodies,
        pipeOut: ending === "|",
      };
      segments.push(segment);
      ownSegments.push(segment);
      currentHeredocBodies = [];
    }
    if (ending !== undefined && ownSegments.length > 0) pendingSeparators.add(ending);
    words = [];
  };

  const readAnsiCQuoted = (start: number): number => {
    const current = startToken();
    markQuoted(current);
    let index = start;
    while (index < command.length && command[index] !== "'") {
      const ch = command[index] ?? "";
      if (ch === "\\") {
        if (index + 1 >= command.length) {
          current.text += "\\";
          index++;
          break;
        }
        const next = command[index + 1] ?? "";
        if (next === "n") {
          current.text += "\n";
          index += 2;
        } else if (next === "r") {
          current.text += "\r";
          index += 2;
        } else if (next === "t") {
          current.text += "\t";
          index += 2;
        } else if (next === "a") {
          current.text += "\x07";
          index += 2;
        } else if (next === "b") {
          current.text += "\b";
          index += 2;
        } else if (next === "e" || next === "E") {
          current.text += "\x1b";
          index += 2;
        } else if (next === "f") {
          current.text += "\f";
          index += 2;
        } else if (next === "v") {
          current.text += "\v";
          index += 2;
        } else if (next === "x") {
          const hex = /^[0-9a-fA-F]{1,2}/.exec(command.slice(index + 2))?.[0];
          if (hex !== undefined) {
            current.text += String.fromCharCode(Number.parseInt(hex, 16));
            index += 2 + hex.length;
          } else {
            current.text += "\\x";
            index += 2;
          }
        } else if (next === "u" || next === "U") {
          const maxLen = next === "u" ? 4 : 8;
          const hex = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(command.slice(index + 2))?.[0];
          if (hex !== undefined) {
            const codePoint = Number.parseInt(hex, 16);
            if (codePoint <= 0x10ffff) current.text += String.fromCodePoint(codePoint);
            index += 2 + hex.length;
          } else {
            current.text += `\\${next}`;
            index += 2;
          }
        } else if (next >= "0" && next <= "7") {
          const oct = /^[0-7]{1,3}/.exec(command.slice(index + 1))?.[0] ?? next;
          current.text += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
          index += 1 + oct.length;
        } else {
          current.text += next;
          index += 2;
        }
      } else {
        const chunkStart = index;
        index++;
        while (index < command.length && command[index] !== "'" && command[index] !== "\\") {
          index++;
        }
        current.text += command.slice(chunkStart, index);
      }
    }
    return index < command.length ? index + 1 : index;
  };

  const findSubstitutionEnd = (
    source: string,
    start: number,
  ): { readonly end: number; readonly isArith: boolean } => {
    let depth = 0;
    let openQuote: "'" | '"' | "$'" | undefined;
    let droppedToOneAt = -1;
    let index = start + 1;
    for (; index < source.length; index++) {
      const char = source[index];
      if (openQuote !== undefined) {
        if (char === "\\" && (openQuote === '"' || openQuote === "$'")) index++;
        else if (
          (openQuote === "$'" && char === "'") ||
          (openQuote !== "$'" && char === openQuote)
        ) {
          openQuote = undefined;
        }
        continue;
      }
      if (char === "\\") index++;
      else if (char === "$" && source[index + 1] === "'") {
        openQuote = "$'";
        index++;
      } else if (char === "'" || char === '"') openQuote = char;
      else if (char === "(") depth++;
      else if (char === ")") {
        depth--;
        if (depth === 1 && droppedToOneAt < 0) droppedToOneAt = index;
        if (depth === 0) break;
      }
    }
    const isArith =
      source[start] === "$" &&
      source[start + 2] === "(" &&
      index > start + 2 &&
      source[index - 1] === ")" &&
      (droppedToOneAt < 0 || droppedToOneAt === index - 1);
    return { end: index, isArith };
  };

  const readSubstitution = (start: number): number => {
    if (nestingDepth + scopes.length > MAX_NESTING_DEPTH) throw new ShellNestingLimitError();
    const { end, isArith } = findSubstitutionEnd(command, start);
    const inner = isArith ? command.slice(start + 3, end - 1) : command.slice(start + 2, end);
    nested.push(...scopedSegments(inner, childScope(), nestingDepth + 1, isArith));
    startToken().text += command.slice(start, end + 1);
    return end + 1;
  };

  const readBacktick = (start: number): number => {
    if (nestingDepth + scopes.length > MAX_NESTING_DEPTH) throw new ShellNestingLimitError();
    let index = start + 1;
    while (index < command.length && command[index] !== "`") {
      index += command[index] === "\\" ? 2 : 1;
    }
    nested.push(...scopedSegments(command.slice(start + 1, index), childScope(), nestingDepth + 1));
    startToken().text += command.slice(start, index + 1);
    return index + 1;
  };

  const readDoubleQuoted = (start: number): number => {
    const current = startToken();
    markQuoted(current);
    let index = start;
    while (index < command.length && command[index] !== '"') {
      const char = command[index];
      const next = command[index + 1];
      if (char === "\\" && next !== undefined && '"\\$`\n'.includes(next)) {
        if (next !== "\n") current.text += next;
        index += 2;
      } else if (char === "$" && next === "(") {
        index = readSubstitution(index);
      } else if (char === "`") {
        index = readBacktick(index);
      } else {
        const chunkStart = index;
        index++;
        while (index < command.length) {
          const inner = command[index];
          if (
            inner === '"' ||
            inner === "\\" ||
            inner === "`" ||
            (inner === "$" && command[index + 1] === "(")
          ) {
            break;
          }
          index++;
        }
        current.text += command.slice(chunkStart, index);
      }
    }
    return index + 1;
  };

  const scanHeredocSubstitutions = (body: string): void => {
    let pos = 0;
    while (pos < body.length) {
      const ch = body[pos] ?? "";
      const nx = body[pos + 1];
      if (ch === "\\") {
        pos += nx === "$" || nx === "`" || nx === "\\" || nx === "\n" ? 2 : 1;
      } else if (ch === "$" && nx === "(") {
        if (nestingDepth + scopes.length > MAX_NESTING_DEPTH) throw new ShellNestingLimitError();
        const { end, isArith } = findSubstitutionEnd(body, pos);
        const inner = isArith ? body.slice(pos + 3, end - 1) : body.slice(pos + 2, end);
        nested.push(...scopedSegments(inner, childScope(), nestingDepth + 1, isArith));
        pos = end + 1;
      } else if (ch === "`") {
        if (nestingDepth + scopes.length > MAX_NESTING_DEPTH) throw new ShellNestingLimitError();
        let end = pos + 1;
        while (end < body.length && body[end] !== "`") {
          end += body[end] === "\\" ? 2 : 1;
        }
        nested.push(...scopedSegments(body.slice(pos + 1, end), childScope(), nestingDepth + 1));
        pos = end + 1;
      } else {
        pos++;
      }
    }
  };

  const skipHeredocBodies = (start: number): number => {
    let index = start;
    for (const { delimiter, strip, quoted, bodies } of heredocs.splice(0)) {
      const bodyLines: Array<string> = [];
      while (index < command.length) {
        const newline = command.indexOf("\n", index);
        const end = newline === -1 ? command.length : newline;
        let line = command.slice(index, end);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        index = end + 1;
        const normalized = strip ? line.replace(/^\t+/, "") : line;
        if (normalized === delimiter) break;
        bodyLines.push(normalized);
      }
      if (bodyLines.length > 0) {
        const body = bodyLines.join("\n");
        bodies.push(body);
        if (!quoted) scanHeredocSubstitutions(body);
      }
    }
    heredocOperator = undefined;
    return index;
  };

  let index = 0;
  while (index < command.length) {
    const char = command[index] ?? "";
    const next = command[index + 1];
    if (char === "'") {
      const close = command.indexOf("'", index + 1);
      const end = close === -1 ? command.length : close;
      const current = startToken();
      markQuoted(current);
      current.text += command.slice(index + 1, end);
      index = end + 1;
    } else if (char === "$" && next === "'") {
      index = readAnsiCQuoted(index + 2);
    } else if (char === '"') {
      index = readDoubleQuoted(index + 1);
    } else if (char === "\\") {
      if (next !== undefined && next !== "\n") {
        const current = startToken();
        markQuoted(current);
        current.text += next;
      }
      index += 2;
    } else if (char === "$" && next === "(") {
      index = readSubstitution(index);
    } else if (
      (char === "<" || char === ">") &&
      next === "(" &&
      !(
        token !== undefined &&
        !token.quoted &&
        (token.text.endsWith("<") || token.text.endsWith(">"))
      )
    ) {
      index = readSubstitution(index);
    } else if (char === "<" || char === ">") {
      if (
        token !== undefined &&
        (token.quoted || !/^(?:\d+|&|[<>]|<<|\d+[<>]|\d+<<|&>)$/.test(token.text))
      ) {
        finishWord();
      }
      const current = startToken();
      current.text += char;
      current.lastUnquoted = index;
      index++;
    } else if (char === "`") {
      index = readBacktick(index);
    } else if (char === " " || char === "\t" || char === "\r") {
      finishWord();
      index++;
    } else if (char === "#" && token === undefined) {
      const newline = command.indexOf("\n", index);
      index = newline === -1 ? command.length : newline;
    } else if (char === "\n") {
      const continues = words.length === 0 && token === undefined && pendingSeparators.size > 0;
      finishSegment(continues ? undefined : ";");
      index = skipHeredocBodies(index + 1);
    } else if (char === "(" && (token === undefined || arithStack.length > 0)) {
      if (nestingDepth + scopes.length > MAX_NESTING_DEPTH) throw new ShellNestingLimitError();
      if (arithStack.length > 0) {
        finishWord();
        arithStack[arithStack.length - 1] = (arithStack.at(-1) ?? 0) + 1;
        scopes.push(childScope());
        index++;
      } else if (next === "(") {
        finishSegment(undefined);
        arithStack.push(0);
        scopes.push(childScope());
        index += 2;
      } else {
        if (definesFunction(words)) skipsCommands = true;
        finishSegment(undefined);
        scopes.push(childScope());
        index++;
      }
    } else if (char === ")") {
      finishSegment(undefined);
      if (arithStack.length > 0) {
        const top = arithStack.at(-1) ?? 0;
        if (top > 0) {
          arithStack[arithStack.length - 1] = top - 1;
          if (scopes.length > 1) scopes.pop();
          index++;
        } else if (next === ")") {
          arithStack.pop();
          if (scopes.length > 1) scopes.pop();
          index += 2;
        } else {
          arithStack.pop();
          if (scopes.length > 1) scopes.pop();
          index++;
        }
      } else {
        if (scopes.length > 1) scopes.pop();
        index++;
      }
    } else if (char === ";") {
      finishSegment(";");
      index++;
    } else if (char === "|") {
      const clobber = command[index - 1] === ">" && token?.lastUnquoted === index - 1;
      if (clobber) {
        finishSegment(undefined);
        index++;
      } else {
        finishSegment(next === "|" ? "||" : "|");
        index += next === "|" || next === "&" ? 2 : 1;
      }
    } else if (char === "&") {
      if (next === "&") {
        finishSegment("&&");
        index += 2;
      } else if (
        next === ">" ||
        token?.text.endsWith(">") === true ||
        token?.text.endsWith("<") === true
      ) {
        startToken().text += char;
        index++;
      } else {
        finishSegment("&");
        index++;
      }
    } else {
      const current = startToken();
      if (char === "(") {
        if (words.length === 0 && !current.quoted && FUNCTION_NAME.test(current.text)) {
          skipsCommands = true;
        }
        current.text += "(";
        current.lastUnquoted = index;
        index++;
      } else {
        const chunkStart = index;
        index++;
        while (index < command.length) {
          const inner = command[index];
          if (
            inner === "'" ||
            inner === '"' ||
            inner === "\\" ||
            inner === "`" ||
            inner === " " ||
            inner === "\t" ||
            inner === "\r" ||
            inner === "\n" ||
            inner === "(" ||
            inner === ")" ||
            inner === ";" ||
            inner === "|" ||
            inner === "&" ||
            inner === "<" ||
            inner === ">" ||
            (inner === "$" && (command[index + 1] === "(" || command[index + 1] === "'"))
          ) {
            break;
          }
          index++;
        }
        current.text += command.slice(chunkStart, index);
        current.lastUnquoted = index - 1;
      }
    }
  }
  finishSegment(undefined);
  const setupKnown = setupStateKnown(separators, skipsCommands);
  for (const segment of ownSegments) segment.setupKnown = setupKnown;
  return segments;
}

function setupStateKnown(separators: ReadonlySet<Separator>, skipsCommands: boolean): boolean {
  if (skipsCommands) return false;
  if (separators.has("||") || separators.has("|") || separators.has("&")) return false;
  return !(separators.has("&&") && separators.has(";"));
}

function changesControlFlow(words: ReadonlyArray<string>): boolean {
  for (const word of words) {
    if (word === "!" || COMPOUND_WORDS.has(word)) return true;
    if (!RESERVED_WORDS.has(word)) return false;
  }
  return false;
}

function definesFunction(words: ReadonlyArray<string>): boolean {
  const name = words.length === 1 ? words[0] : undefined;
  return name !== undefined && !RESERVED_WORDS.has(name) && FUNCTION_NAME.test(name);
}

export function commandWords(segmentWords: ReadonlyArray<string>): {
  assignments: Array<string>;
  words: Array<string>;
  assignsShell: boolean;
} {
  const result: Array<string> = [];
  for (let index = 0; index < segmentWords.length; index++) {
    const word = segmentWords[index] ?? "";
    if (REDIRECT_OPERATOR.test(word)) {
      index++;
      continue;
    }
    if (ATTACHED_REDIRECT.test(word)) continue;
    result.push(word);
  }
  const assignments: Array<string> = [];
  let start = 0;
  while (RESERVED_WORDS.has(result[start] ?? "")) start++;
  while (ASSIGNMENT.test(result[start] ?? "")) assignments.push(result[start++] ?? "");
  if (start === result.length) return { assignments, words: [], assignsShell: true };
  if (result[start] === "sudo") return { assignments, words: [], assignsShell: false };
  if (result[start] === "env") {
    start++;
    while ((result[start] ?? "").startsWith("-")) {
      const option = result[start] ?? "";
      if (option === "--") {
        start++;
        break;
      }
      const name = result[start + 1] ?? "";
      const keepsDaemon = VARIABLE_NAME.test(name) && !Object.hasOwn(DOCKER_ENVIRONMENT, name);
      if ((option !== "-u" && option !== "--unset") || !keepsDaemon) {
        return { assignments, words: [], assignsShell: false };
      }
      start += 2;
    }
  }
  while (ASSIGNMENT.test(result[start] ?? "")) assignments.push(result[start++] ?? "");
  return { assignments, words: result.slice(start), assignsShell: false };
}

export function dockerEnvironment(
  environment: Readonly<Record<string, string>>,
  assignments: ReadonlyArray<string>,
): Record<string, string> {
  const result = { ...environment };
  for (const assignment of assignments) {
    if (!ASSIGNMENT.test(assignment)) continue;
    const equals = assignment.indexOf("=");
    const variable = assignment.slice(0, equals);
    if (Object.hasOwn(DOCKER_ENVIRONMENT, variable))
      result[variable] = assignment.slice(equals + 1);
  }
  return result;
}

export function settledEnvironment(
  segment: ScopedSegment,
  before: Readonly<Record<string, string>> | undefined,
  after: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (segment.setupKnown) return after;
  if (before === undefined || after === undefined) return undefined;
  const variables = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...variables].every((variable) => before[variable] === after[variable])
    ? after
    : undefined;
}

export function namesDaemonVariable(word: string): boolean {
  const equals = word.indexOf("=");
  return Object.hasOwn(DOCKER_ENVIRONMENT, equals < 0 ? word : word.slice(0, equals));
}

export function exportIsTracked(args: ReadonlyArray<string>): boolean {
  const operands = args[0] === "--" ? args.slice(1) : args;
  return operands.every(
    (word) => ASSIGNMENT.test(word) || (VARIABLE_NAME.test(word) && !namesDaemonVariable(word)),
  );
}

export function unsetVariables(args: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  let start = 0;
  while (args[start] === "-v") start++;
  if (args[start] === "--") start++;
  const operands = args.slice(start);
  return operands.every((word) => VARIABLE_NAME.test(word)) ? operands : undefined;
}

export function declarationIsTracked(args: ReadonlyArray<string>): boolean {
  return args.every((word) => {
    if (word.startsWith("-") || word.startsWith("+")) return !UNRESOLVED.test(word);
    return (ASSIGNMENT.test(word) || VARIABLE_NAME.test(word)) && !namesDaemonVariable(word);
  });
}

export function quote(word: string): string {
  return SAFE_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

export function resolvePath(
  word: string,
  base: string | undefined,
  home: string,
): string | undefined {
  if (UNRESOLVED.test(word)) return undefined;
  if (word === "~") return resolve(home);
  if (word.startsWith("~/")) return resolve(home, word.slice(2));
  if (word.startsWith("~")) return undefined;
  if (isAbsolute(word)) return resolve(word);
  return base === undefined ? undefined : resolve(base, word);
}

export function changeDirectory(
  args: ReadonlyArray<string>,
  directory: string | undefined,
  home: string,
): string | undefined {
  const target = args.find((word) => word === "-" || !word.startsWith("-"));
  if (target === undefined) return resolve(home);
  if (target === "-") return undefined;
  return resolvePath(target, directory, home);
}

export function lastAbsoluteLine(output: string): string | undefined {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && isAbsolute(line))
    .pop();
}

export function containsInOrder(
  words: ReadonlyArray<string>,
  sequence: ReadonlyArray<string>,
): boolean {
  let position = 0;
  for (const word of words) {
    if (word === sequence[position]) position++;
    if (position === sequence.length) return true;
  }
  return sequence.length === 0;
}

export function matchesCommand(
  name: string,
  words: ReadonlyArray<string>,
  pattern: ReadonlyArray<string>,
): boolean {
  return name === pattern[0] && containsInOrder(words.slice(1), pattern.slice(1));
}

export function gitArguments(
  words: ReadonlyArray<string>,
  directory: string | undefined,
  home: string,
): { directory: string | undefined; args: Array<string> } {
  let current = directory;
  let index = 1;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (Object.hasOwn(GIT_VALUE_OPTIONS, word)) {
      const value = words[index + 1];
      if (word === "-C")
        current = value === undefined ? undefined : resolvePath(value, current, home);
      index += 2;
    } else if (word.startsWith("-")) {
      index++;
    } else {
      break;
    }
  }
  return { directory: current, args: words.slice(index) };
}

export function dockerCommand(
  name: string,
  words: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>> | undefined,
): { target: DockerTarget | undefined; args: Array<string> } | undefined {
  if (name !== "docker" && name !== "docker-compose") return undefined;
  const target: DockerTarget = { environment: {}, options: [] };
  let literal = environment !== undefined;
  for (const [variable, value] of Object.entries(environment ?? {})) {
    if (value === "") continue;
    if (UNRESOLVED.test(value)) literal = false;
    target.environment[variable] = value;
  }
  if (name === "docker-compose") {
    return { target: literal ? target : undefined, args: ["compose", ...words.slice(1)] };
  }

  let index = 1;
  while (index < words.length && (words[index] ?? "").startsWith("-")) {
    const word = words[index] ?? "";
    const equals = word.indexOf("=");
    const option = equals > 0 ? word.slice(0, equals) : word;
    const longName = DOCKER_CONNECTION_VALUE_OPTIONS[option];
    if (longName !== undefined) {
      const value = equals > 0 ? word.slice(equals + 1) : words[index + 1];
      index += equals > 0 ? 1 : 2;
      if (value === undefined) break;
      if (UNRESOLVED.test(value)) literal = false;
      target.options.push(longName, value);
    } else {
      if (Object.hasOwn(DOCKER_CONNECTION_FLAGS, option)) target.options.push(word);
      index += Object.hasOwn(DOCKER_LOG_LEVEL_OPTIONS, option) && equals < 0 ? 2 : 1;
    }
  }
  return { target: literal ? target : undefined, args: words.slice(index) };
}

export function dockerPrefix(target: DockerTarget): string {
  return [
    ...Object.entries(target.environment).map(([variable, value]) => `${variable}=${quote(value)}`),
    "docker",
    ...target.options.map(quote),
  ].join(" ");
}

export function sshFlags(args: ReadonlyArray<string>): Set<string> {
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const word = args[index] ?? "";
    if (!word.startsWith("-") || word.startsWith("--") || word === "-") continue;
    for (let position = 1; position < word.length; position++) {
      const letter = word[position] ?? "";
      flags.add(letter);
      if (SSH_VALUE_FLAGS.includes(letter)) {
        if (position === word.length - 1) index++;
        break;
      }
    }
  }
  return flags;
}
