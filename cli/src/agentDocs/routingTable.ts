export interface SectionTable {
  readonly header: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

export interface ContextTreeTable {
  readonly header: ReadonlyArray<string>;

  readonly firstCells: ReadonlyArray<string>;
}

const SECTION = "\x02";
const HEADING = "\x03";
const TABLE_START = "\x04";
const TABLE_END = "\x05";

const omit = (): string => "";
const markup = (): string => "\x01";

export function sectionTable(text: string, title: string): SectionTable | null {
  const tables: Array<SectionTable> = [];
  let rowCells: Array<string> = [];
  let tableRows: Array<Array<string>> = [];
  const rendered = Bun.markdown.render(text, {
    heading: (children, { level }) => (level === 2 && children === title ? SECTION : HEADING),
    table: () => {
      const [header = [], ...rows] = tableRows;
      tableRows = [];
      const index = tables.length;
      tables.push({ header, rows });
      return `${TABLE_START}${index}${TABLE_END}`;
    },
    th: (value) => {
      rowCells.push(value);
      return "";
    },
    td: (value) => {
      rowCells.push(value);
      return "";
    },
    tr: () => {
      tableRows.push(rowCells);
      rowCells = [];
      return "";
    },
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
  });
  const section = rendered.indexOf(SECTION);
  if (section === -1) return null;
  for (let i = section + 1; i < rendered.length; i += 1) {
    const ch = rendered[i];
    if (ch === HEADING || ch === SECTION) return null;
    if (ch === TABLE_START) {
      const end = rendered.indexOf(TABLE_END, i + 1);
      return end === -1 ? null : (tables[Number(rendered.slice(i + 1, end))] ?? null);
    }
  }
  return null;
}

export function contextTreeTable(text: string): ContextTreeTable | null {
  const table = sectionTable(text, "Context tree");
  return table && { header: table.header, firstCells: table.rows.map((row) => row[0] ?? "") };
}
