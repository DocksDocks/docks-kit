interface ShellCommand {
  readonly words: ReadonlyArray<string>;
  readonly quoted: ReadonlyArray<boolean>;
  readonly stdin: string | null;
}

interface HeredocTarget {
  stdin: string;
}

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

interface PendingHeredoc extends Heredoc {
  readonly target: HeredocTarget;
}

function parseShell(src: string): ShellCommand[] {
  const commands: Array<{ words: string[]; quoted: boolean[]; stdin: string | HeredocTarget | null }> = [];
  let words: string[] = [];
  let quoted: boolean[] = [];
  let word: string | null = null;
  let wordQuoted = false;
  let stdin: string | HeredocTarget | null = null;
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;

  const pushWord = (): void => {
    if (word !== null) {
      words.push(word);
      quoted.push(wordQuoted);
    }
    word = null;
    wordQuoted = false;
  };
  const endCommand = (): void => {
    pushWord();
    if (words.length > 0) commands.push({ words, quoted, stdin });
    words = [];
    quoted = [];
    stdin = null;
  };
  const readHeredocBodies = (): void => {
    for (const doc of pendingHeredocs.splice(0)) {
      const lines: string[] = [];
      while (i < src.length) {
        const end = src.indexOf('\n', i);
        const rawLine = end === -1 ? src.slice(i) : src.slice(i, end);
        i = end === -1 ? src.length : end + 1;
        const line = doc.stripTabs ? rawLine.replace(/^\t+/u, '') : rawLine;
        if (line === doc.delimiter) break;
        lines.push(line);
      }
      doc.target.stdin = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    }
  };

  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      endCommand();
      i += 1;
      if (pendingHeredocs.length > 0) readHeredocBodies();
      continue;
    }
    if (c === ' ' || c === '\t') {
      pushWord();
      i += 1;
      continue;
    }
    if (c === '#' && word === null) {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      endCommand();
      i += 1;
      continue;
    }
    if (c === '<' && src.startsWith('<<<', i)) {
      pushWord();
      i += 3;
      while (src[i] === ' ' || src[i] === '\t') i += 1;
      const { value, next } = readWord(src, i);
      i = next;
      stdin = `${value}\n`;
      continue;
    }
    if (c === '<' && src[i + 1] === '<') {
      pushWord();
      i += 2;
      const stripTabs = src[i] === '-';
      if (stripTabs) i += 1;
      while (src[i] === ' ' || src[i] === '\t') i += 1;
      const { value, next } = readWord(src, i);
      i = next;
      const target = { stdin: '' };
      pendingHeredocs.push({ delimiter: value, stripTabs, target });
      stdin = target;
      continue;
    }
    if (c === '>' || c === '<') {
      pushWord();
      i += 1;
      while (src[i] === '>' || src[i] === '&') i += 1;
      while (src[i] === ' ' || src[i] === '\t') i += 1;
      i = readWord(src, i).next;
      continue;
    }
    const { value, next, quoted: partQuoted } = readWord(src, i);
    word = (word ?? '') + value;
    wordQuoted ||= partQuoted;
    i = next;
  }
  endCommand();
  return commands.map(({ words: commandWords, quoted: commandQuoted, stdin: commandStdin }) => ({
    words: commandWords,
    quoted: commandQuoted,
    stdin: commandStdin !== null && typeof commandStdin === 'object' ? commandStdin.stdin : commandStdin,
  }));
}

function readWord(src: string, start: number): { value: string; next: number; quoted: boolean } {
  let i = start;
  let value = '';
  let quoted = false;
  while (i < src.length) {
    const c = src[i];
    if (' \t\n;&|()<>'.includes(c)) break;
    if (c === '\\' || c === "'" || c === '"') quoted = true;
    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i += 2;
        continue;
      }
      value += src[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end === -1 ? src.length : end;
      value += src.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && '$`"\\\n'.includes(src[i + 1])) {
          if (src[i + 1] !== '\n') value += src[i + 1];
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '(') {
          const end = substitutionEnd(src, i + 2);
          value += src.slice(i, end);
          i = end;
          continue;
        }
        value += src[i];
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const end = substitutionEnd(src, i + 2);
      value += src.slice(i, end);
      i = end;
      continue;
    }
    value += c;
    i += 1;
  }
  return { value, next: i, quoted };
}

function substitutionEnd(src: string, start: number): number {
  let depth = 1;
  let i = start;
  const heredocs: Heredoc[] = [];
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < src.length && src[i] !== '"') i += src[i] === '\\' ? 2 : 1;
      i += 1;
      continue;
    }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      i += 2;
      const stripTabs = src[i] === '-';
      if (stripTabs) i += 1;
      while (src[i] === ' ' || src[i] === '\t') i += 1;
      const { value, next } = readWord(src, i);
      heredocs.push({ delimiter: value, stripTabs });
      i = next;
      continue;
    }
    if (c === '\n' && heredocs.length > 0) {
      i += 1;
      for (const doc of heredocs.splice(0)) {
        while (i < src.length) {
          const end = src.indexOf('\n', i);
          const rawLine = end === -1 ? src.slice(i) : src.slice(i, end);
          i = end === -1 ? src.length : end + 1;
          const line = doc.stripTabs ? rawLine.replace(/^\t+/u, '') : rawLine;
          if (line.trim() === doc.delimiter) break;
        }
      }
      continue;
    }
    if (c === '(') depth += 1;
    if (c === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return src.length;
}

const NOT_COMMANDS: ReadonlySet<string> = new Set(['bash', 'todo', 'yield', 'ask', 'grep', 'web_search']);
const EXTRA_COMMANDS: ReadonlyArray<string> = ['resolve', 'reject', 'propose', 'report_issue'];
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  '!',
  'case',
  'coproc',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'select',
  'then',
  'time',
  'until',
  'while',
  '{',
  '}',
  '[[',
  ']]',
]);
const UNMODELED_SYNTAX = /[(`{}#]|(?<!\w)case(?!\w)|<<|\d[<>]/u;
const LITERAL_CHAR = /^[\p{L}\p{N}_\-./:,@%+= \t\n;&|]$/u;

function unreadSyntax(command: string): string | undefined {
  let quote: string | null = null;
  let i = 0;
  while (i < command.length) {
    const c = String.fromCodePoint(command.codePointAt(i) ?? 0);
    if (c === '$' || c === '\\' || c === '`') return c;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === '!') return c;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '<' || c === '>') return /^[<>]+[|&]?/u.exec(command.slice(i))?.[0];
    else if (c === '+' && command[i + 1] === '=') return '+=';
    else if (!LITERAL_CHAR.test(c)) return c;
    i += c.length;
  }
  return quote === null ? undefined : 'unclosed quote';
}

function commandIndex(words: ReadonlyArray<string>): number {
  let k = 0;
  while (k < words.length && ASSIGNMENT.test(words[k])) k += 1;
  return k;
}

function firstToolCommand(commands: ReadonlyArray<ShellCommand>, names: ReadonlySet<string>): string | undefined {
  for (const { words } of commands) {
    const head = words[commandIndex(words)];
    if (head !== undefined && names.has(head)) return head;
  }
  return undefined;
}

export function serviceToolCommand(
  command: string,
  name: unknown,
  activeTools: () => ReadonlyArray<string>,
): string | null {
  if (typeof name !== 'string' || name.trim() === '') return null;
  const raw = command.includes('\\\n')
    ? 'line continuation'
    : (UNMODELED_SYNTAX.exec(command)?.[0] ?? unreadSyntax(command));
  const commands = raw === undefined ? parseShell(command) : [];
  const syntax =
    raw ??
    commands
      .map(({ words, quoted }) => (quoted[commandIndex(words)] ? undefined : words[commandIndex(words)]))
      .find((word) => word !== undefined && RESERVED_WORDS.has(word));
  if (syntax !== undefined) {
    return (
      `tool-name-guard: a named service line holds unmodeled shell syntax (\`${syntax}\`). ` +
      'Run tool commands without `name`, and start the service from a plain command line or a script file.'
    );
  }
  const names = new Set([...activeTools().filter((tool) => !NOT_COMMANDS.has(tool)), ...EXTRA_COMMANDS]);
  const head = firstToolCommand(commands, names);
  if (head === undefined) return null;
  return (
    `tool-name-guard: a named service cannot run the tool command \`${head}\`. ` +
    'Run tool commands without `name`, and start the service with a shell command.'
  );
}
