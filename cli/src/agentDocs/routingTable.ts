export interface SectionTable {
  readonly header: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

export interface ContextTreeTable {
  readonly header: ReadonlyArray<string>;

  readonly firstCells: ReadonlyArray<string>;
}

const RECORD = "\x1e";
const SECTION = "section\n";
const TABLE = "table ";

const omit = (): string => "";
const markup = (): string => "\x01";
const cell = (value: string): string => `${JSON.stringify(value)},`;
const isTableRow = (row: unknown): row is Array<string> =>
  Array.isArray(row) && row.every((value: unknown) => typeof value === "string");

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
  const table: unknown = JSON.parse(first.slice(TABLE.length, first.indexOf("\n")));
  if (!Array.isArray(table) || !table.every(isTableRow)) return null;
  const [header = [], ...rows] = table;
  return { header, rows };
}

export function contextTreeTable(text: string): ContextTreeTable | null {
  const table = sectionTable(text, "Context tree");
  return table && { header: table.header, firstCells: table.rows.map((row) => row[0] ?? "") };
}
