/**
 * The root routing table of a context tree, read with Bun's built-in CommonMark parser (`Bun.markdown`,
 * https://bun.sh/docs/runtime/markdown): the first table after the first level-2 `Context tree` heading, as a reader
 * sees the rendered page. A table in a fenced block, an HTML comment, a block quote, or a list does not count, and a
 * heading line in one of them starts no section. The renderer only finds that table; it is no general Markdown reader.
 */

/**
 * The cells of the routing table, each as rendered: a code span as `\0<text>\0`, any link, image, emphasis, strong,
 * strikethrough, or HTML block as `\x01`, and plain text, raw inline HTML included, as is.
 */
export interface ContextTreeTable {
  readonly header: ReadonlyArray<string>;
  /** The first cell of each body row. */
  readonly firstCells: ReadonlyArray<string>;
}

const omit = (): string => "";
const inlineMarkup = (): string => "\x01";
const cell = (value: string): string => `${JSON.stringify(value)},`;

/**
 * The routing table of `text`, or null when the first block after the first `## Context tree` heading is no table.
 * Paragraphs, HTML blocks, code blocks, block quotes, lists, and thematic breaks between the heading and the table
 * render to nothing, so the table may follow them; another heading ends the section.
 */
export function contextTreeTable(text: string): ContextTreeTable | null {
  const blocks = Bun.markdown.render(text, {
    heading: (title, { level }) =>
      level === 2 && title === "Context tree" ? "root\n" : "heading\n",
    table: (rows) =>
      `table ${JSON.stringify(
        rows
          .trimEnd()
          .split("\n")
          .map((row): unknown => JSON.parse(row)),
      )}\n`,
    th: cell,
    td: cell,
    tr: (cells) => `[${cells.slice(0, -1)}]\n`,
    codespan: (value) => `\0${value}\0`,
    paragraph: omit,
    html: inlineMarkup,
    link: inlineMarkup,
    image: inlineMarkup,
    strong: inlineMarkup,
    emphasis: inlineMarkup,
    strikethrough: inlineMarkup,
    code: omit,
    blockquote: omit,
    list: omit,
    hr: omit,
  });
  const [, section] = blocks.split(/^root\n/mu, 2);
  // Each block before the table rendered to nothing or to `\x01` marks; JSON escapes a `\x01` inside the table.
  const line = section?.split("\n", 1)[0];
  const first = line?.slice(line.lastIndexOf("\x01") + 1);
  if (first === undefined || !first.startsWith("table ")) return null;
  const [header = [], ...rows] = JSON.parse(first.slice("table ".length)) as Array<Array<string>>;
  return { header, firstCells: rows.map((row) => row[0] ?? "") };
}
