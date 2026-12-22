import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { extname, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export interface MarkdownScan {
  readonly count: number;

  readonly htmlHeadings: ReadonlyArray<number>;

  readonly headings: ReadonlyArray<{ readonly level: number; readonly text: string }>;

  readonly links: ReadonlyArray<string>;

  readonly htmlTargets: ReadonlyArray<string>;

  readonly prose: string;
}

const TAG_LIKE = /<[A-Za-z/!?]/;
const WHOLE_TAG = /^<[A-Za-z][^<>]*>$/;
const TAG_LINE = /^\s*<\/?[A-Za-z][^<>]*>\s*$/;
const RAW_HTML_BLOCK = /^\s*<(?:!--|pre\b|script\b|style\b|textarea\b)/i;
const HTML_TARGET = /\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+))/gi;

interface Chunk {
  readonly text: string;
  code: boolean;
  span?: string;
  ends?: boolean;
}

function markLineEnds(chunks: ReadonlyArray<Chunk>, children: string): void {
  let index = chunks.length - 1;
  const last = chunks[index];
  if (last === undefined) return;
  last.ends = true;
  let at = children.length;
  while (at > 0 && index >= 0) {
    const chunk = chunks[index];
    if (children.endsWith(chunk.text, at)) {
      at -= chunk.text.length;
      index -= 1;
    } else if (children[at - 1] === "\n") {
      chunk.ends = true;
      at -= 1;
    } else {
      return;
    }
  }
}

function trailing(chunks: ReadonlyArray<Chunk>, length: number): ReadonlyArray<Chunk> | null {
  let total = 0;
  let start = chunks.length;
  while (start > 0 && total < length) {
    start -= 1;
    total += chunks[start]?.text.length ?? 0;
  }
  return total === length ? chunks.slice(start) : null;
}

const htmlTargetsOf = (html: string): Array<string> =>
  [...html.matchAll(HTML_TARGET)].map((match) => match[1] ?? match[2] ?? match[3] ?? "");

function scanText(text: string, title: string | undefined): MarkdownScan {
  const htmlBlocks: Array<string> = [];
  const chunks: Array<Chunk> = [];
  const htmlHeadings: Array<number> = [];
  const headingList: Array<{ readonly level: number; readonly text: string }> = [];
  const links: Array<string> = [];
  const htmlTargets: Array<string> = [];
  let headings = 0;
  let count = 0;
  Bun.markdown.render(text, {
    text: (chunk) => {
      chunks.push({ text: chunk, code: false });
      return chunk;
    },
    codespan: (children) => {
      (trailing(chunks, children.length) ?? []).forEach((chunk, index) => {
        chunk.code = true;
        chunk.span = index === 0 ? `\`${children.replaceAll("`", "'")}\`` : "";
      });
      return children;
    },
    code: (children) => {
      for (const chunk of trailing(chunks, children.length) ?? []) chunk.code = true;
      return children;
    },
    paragraph: (children) => {
      markLineEnds(chunks, children);
      return children;
    },
    listItem: (children) => {
      markLineEnds(chunks, children);
      return children;
    },
    th: (children) => {
      markLineEnds(chunks, children);
      return children;
    },
    td: (children) => {
      markLineEnds(chunks, children);
      return children;
    },
    heading: (children, meta) => {
      headings += 1;
      markLineEnds(chunks, children);
      const own = trailing(chunks, children.length);
      const headingText = children.replace(/\s+/g, " ").trim();
      headingList.push({ level: meta.level, text: headingText });
      if (own === null || own.some((chunk) => !chunk.code && TAG_LIKE.test(chunk.text))) {
        htmlHeadings.push(headings);
      } else if (headingText === title) {
        count += 1;
      }
      return children;
    },
    link: (children, meta) => {
      links.push(meta.href);
      return children;
    },
    image: (children, meta) => {
      links.push(meta.src);
      return children;
    },
    html: (children) => {
      if (RAW_HTML_BLOCK.test(children)) return children;
      const lines = children.split("\n");
      const markdown = lines.filter((line) => !TAG_LINE.test(line));
      for (const line of lines) if (TAG_LINE.test(line)) htmlTargets.push(...htmlTargetsOf(line));
      if (markdown.length < lines.length) htmlBlocks.push(markdown.join("\n"));
      return children;
    },
  });
  for (const chunk of chunks) {
    if (!chunk.code && WHOLE_TAG.test(chunk.text)) htmlTargets.push(...htmlTargetsOf(chunk.text));
  }
  const prose = chunks
    .map((chunk) => (chunk.code ? (chunk.span ?? "\n") : chunk.text) + (chunk.ends ? "\n" : ""))
    .join("");
  for (const block of htmlBlocks) {
    const inner = scanText(block, title);
    links.push(...inner.links);
    htmlTargets.push(...inner.htmlTargets);
  }
  return { count, htmlHeadings, headings: headingList, links, htmlTargets, prose };
}

const scanMarkdown = (
  texts: ReadonlyArray<string>,
  title: string | undefined,
): Array<MarkdownScan> => texts.map((text) => scanText(text, title));

const isStrings = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function isMarkdownScan(value: unknown): value is MarkdownScan {
  if (
    typeof value !== "object" ||
    value === null ||
    !("count" in value) ||
    !("htmlHeadings" in value) ||
    !("headings" in value) ||
    !("links" in value) ||
    !("htmlTargets" in value) ||
    !("prose" in value)
  ) {
    return false;
  }
  const { count, htmlHeadings, headings, links, htmlTargets, prose } = value;
  return (
    typeof prose === "string" &&
    typeof count === "number" &&
    Number.isInteger(count) &&
    count >= 0 &&
    Array.isArray(htmlHeadings) &&
    htmlHeadings.every((position) => Number.isInteger(position) && position >= 1) &&
    Array.isArray(headings) &&
    headings.every(
      (heading) => Number.isInteger(heading?.level) && typeof heading?.text === "string",
    ) &&
    isStrings(links) &&
    isStrings(htmlTargets)
  );
}

const WINDOWS_SUFFIXES = [".exe", ".cmd", ".bat", ""];
const scanCache = new Map<string, Map<string, MarkdownScan>>();

function isRunnable(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (windows) {
      const lower = path.toLowerCase();
      return WINDOWS_SUFFIXES.some((suffix) =>
        suffix === "" ? extname(path) === "" : lower.endsWith(suffix),
      );
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsSearchDirectory(directory: string): string {
  return /^[A-Za-z]:$/.test(directory) ? `${directory}.` : directory;
}

function windowsPathEntries(path: string): Array<string> {
  const entries: Array<string> = [];
  let entry = "";
  let quoted = false;
  for (const char of path) {
    if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) {
      entries.push(entry);
      entry = "";
    } else {
      entry += char;
    }
  }
  entries.push(entry);
  return entries.map((value) =>
    windowsSearchDirectory(/^".*"$/.test(value) ? value.slice(1, -1) : value),
  );
}

export function bunPathCandidates(
  pathEnv: string,
  windows: boolean = process.platform === "win32",
): Array<string> {
  const suffixes = windows ? WINDOWS_SUFFIXES : [""];
  const dirs = windows ? windowsPathEntries(pathEnv) : pathEnv.split(posix.delimiter);
  const joinPath = windows ? win32.join : posix.join;
  const candidates: Array<string> = [];
  for (const dir of dirs) {
    if (dir === "") continue;
    for (const suffix of suffixes) {
      candidates.push(joinPath(dir, `bun${suffix}`));
    }
  }
  return candidates;
}

export function findBun(
  pathEnv: string = process.env["PATH"] ?? "",
  options?: {
    readonly windows?: boolean;
    readonly isRunnable?: (path: string, windows: boolean) => boolean;
  },
): string {
  const windows = options?.windows ?? process.platform === "win32";
  const check = options?.isRunnable ?? isRunnable;
  for (const candidate of bunPathCandidates(pathEnv, windows)) {
    if (check(candidate, windows)) return candidate;
  }
  return "";
}

export function markdownScans(texts: ReadonlyArray<string>, title = ""): Array<MarkdownScan> {
  if (process.versions["bun"] !== undefined) return scanMarkdown(texts, title);
  const bun = findBun();
  if (bun === "") throw new Error("the bun executable is not on PATH");
  const bucketKey = `${bun}\0${title}`;
  let bucket = scanCache.get(bucketKey);
  if (bucket === undefined) {
    bucket = new Map<string, MarkdownScan>();
    scanCache.set(bucketKey, bucket);
  }
  const missing: Array<string> = [];
  const missingSet = new Set<string>();
  for (const text of texts) {
    if (!bucket.has(text) && !missingSet.has(text)) {
      missingSet.add(text);
      missing.push(text);
    }
  }
  if (missing.length > 0) {
    const script = fileURLToPath(import.meta.url);
    const child = spawnSync(bun, [script], {
      input: JSON.stringify({ texts: missing, title }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (child.error !== undefined) throw child.error;
    if (child.status !== 0) {
      throw new Error(
        `${bun} ${script} ended with ${String(child.status ?? child.signal)}: ${child.stderr.trim()}`,
      );
    }
    const scans: unknown = JSON.parse(child.stdout);
    if (!Array.isArray(scans) || scans.length !== missing.length || !scans.every(isMarkdownScan)) {
      throw new Error(`${bun} ${script} did not write one valid Markdown scan per text`);
    }
    for (let index = 0; index < missing.length; index += 1) {
      bucket.set(missing[index], scans[index]);
    }
  }
  return texts.map((text) => bucket.get(text)!);
}

if (import.meta.main) {
  const input: unknown = JSON.parse(await Bun.stdin.text());
  if (
    typeof input !== "object" ||
    input === null ||
    !("texts" in input) ||
    !isStrings(input.texts)
  ) {
    throw new TypeError("expected an array of Markdown texts");
  }
  const title = "title" in input && typeof input.title === "string" ? input.title : undefined;
  process.stdout.write(JSON.stringify(scanMarkdown(input.texts, title)));
}
