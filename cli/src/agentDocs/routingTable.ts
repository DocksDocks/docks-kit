/**
 * A table of a section, each cell as rendered: a code span as `\0<text>\0`, any link, image, emphasis, strong,
 * strikethrough, or HTML as `\x01`, and plain text, raw inline HTML included, as is.
 */
export interface SectionTable {
  readonly header: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

/** The root routing table of a context tree: the table of its `## Context tree` section, cells as in SectionTable. */
export interface ContextTreeTable {
  readonly header: ReadonlyArray<string>;
  /** The first cell of each body row. */
  readonly firstCells: ReadonlyArray<string>;
}

// Heading and table records start at a marker that JSON cells cannot emit unescaped.
const RECORD = "\x1e";
const SECTION = "section\n";
const TABLE = "table ";

const omit = (): string => "";
const markup = (): string => "\x01";
const cell = (value: string): string => `${JSON.stringify(value)},`;

/** The first rendered table below the named level-2 heading, before the next heading. */
export function sectionTable(text: string, title: string): SectionTable | null {
  const records = Bun.markdown
    .render(text, {
      heading: (children, { level }) =>
        `${RECORD}${level === 2 && children === title ? SECTION : "heading\n"}`,
      table: (rows) =>
        `${RECORD}${TABLE}${JSON.stringify(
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
      html: markup,
      link: markup,
      image: markup,
      strong: markup,
      emphasis: markup,
      strikethrough: markup,
      code: omit,
      blockquote: omit,
      list: omit,
      hr: omit,
    })
    .split(RECORD);
  const section = records.findIndex((record) => record.startsWith(SECTION));
  const first = section === -1 ? undefined : records[section + 1];
  if (first === undefined || !first.startsWith(TABLE)) return null;
  const [header = [], ...rows] = JSON.parse(
    first.slice(TABLE.length, first.indexOf("\n")),
  ) as Array<Array<string>>;
  return { header, rows };
}

/** The table of the first `## Context tree` section of `text`, as sectionTable reads it. */
export function contextTreeTable(text: string): ContextTreeTable | null {
  const table = sectionTable(text, "Context tree");
  return table && { header: table.header, firstCells: table.rows.map((row) => row[0] ?? "") };
}
