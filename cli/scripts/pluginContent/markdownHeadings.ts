export interface HeadingScan {
  readonly count: number;

  readonly htmlHeadings: ReadonlyArray<number>;
}

const TAG_LIKE = /<[A-Za-z/!?]/;

interface Chunk {
  readonly text: string;
  code: boolean;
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

export function scanHeadings(texts: ReadonlyArray<string>, title: string): Array<HeadingScan> {
  return texts.map((text) => {
    const chunks: Array<Chunk> = [];
    const htmlHeadings: Array<number> = [];
    let headings = 0;
    let count = 0;
    Bun.markdown.render(text, {
      text: (chunk) => {
        chunks.push({ text: chunk, code: false });
        return chunk;
      },
      codespan: (children) => {
        for (const chunk of trailing(chunks, children.length) ?? []) chunk.code = true;
        return children;
      },
      heading: (children) => {
        headings += 1;
        const own = trailing(chunks, children.length);
        if (own === null || own.some((chunk) => !chunk.code && TAG_LIKE.test(chunk.text))) {
          htmlHeadings.push(headings);
        } else if (children.replace(/\s+/g, " ").trim() === title) {
          count += 1;
        }
        return children;
      },
    });
    return { count, htmlHeadings };
  });
}

if (import.meta.main) {
  const { texts, title } = JSON.parse(await Bun.stdin.text()) as {
    readonly texts: ReadonlyArray<string>;
    readonly title: string;
  };
  process.stdout.write(JSON.stringify(scanHeadings(texts, title)));
}
