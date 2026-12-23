import path from "node:path";

import { Effect } from "effect";

import { type FileListing, fromRoot } from "./fileWalk";
import { contextTreeTable } from "./routingTable";
import { AgentDocsFiles } from "./services";
import {
  asciiLower,
  byteOrder,
  CODE_SPAN,
  type DocsFiles,
  eachGuarded,
  isFile,
  proseLines,
  readText,
  readTextWith,
  recordField,
  ROOT_AGENTS,
} from "./shared";

const ROUTE_CELL = /^\0@?[^\0` ]*AGENTS\.md\0$/u;

const ROUTE_PURPOSE_HEADERS: ReadonlySet<string> = new Set(["Governs", "Scope"]);

function routingRows(agentsMdText: string): Array<string> {
  const table = contextTreeTable(agentsMdText);
  if (
    table === null ||
    table.header[0] !== "Node" ||
    !ROUTE_PURPOSE_HEADERS.has(table.header[1] ?? "")
  )
    return [];
  const routes = new Set<string>();
  for (const cell of table.firstCells) {
    if (ROUTE_CELL.test(cell))
      routes.add(cell.slice(1, -1).replace(/^@/u, "").replace(/^\.\//u, ""));
  }
  return [...routes].sort(byteOrder);
}

export interface RoutingGaps {
  readonly unroutedNodes: ReadonlyArray<string>;
  readonly deadRoutes: ReadonlyArray<string>;
}

export const routingGaps = Effect.fn("agentDocs.routingGaps")(function* (
  root: string,
  nodes: FileListing,
) {
  const rootText = yield* readText(fromRoot(root, ROOT_AGENTS));
  const routes = rootText === null ? [] : routingRows(rootText);
  const gaps: RoutingGaps = {
    unroutedNodes: (yield* nodes).filter((node) => !routes.includes(node)),
    deadRoutes: yield* Effect.filter(routes, (route) =>
      Effect.map(isFile(fromRoot(root, route)), (file) => !file),
    ),
  };
  return gaps;
});

const latin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");
const URL_TEXT = /https?:\/\/[^ )>]*/gu;
const CURLY_OPEN = latin1("\u201C");
const CURLY_CLOSE = latin1("\u201D");
const STEP_NUMBER = /(phase|step|tier)[ -]?[0-9]+/gu;
const LINE_ANCHOR_GLOBAL = /[A-Za-z0-9_./-]+\.[A-Za-z]+:[0-9]+/gu;
const TIME_RELATIVE = /(^|[^a-z])(currently|as of|now has|recently)([^a-z]|$)/u;
const BARE_COUNT =
  /(^|[^0-9.])[0-9]+ (skills|nodes|files|tests|tables|tabs|commands|agents|plugins|rules)([^a-z]|$)/u;

function stripQuoted(line: string): string {
  let nextAscii = line.indexOf('"');
  let nextCurly = line.indexOf(CURLY_OPEN);
  if (nextAscii === -1 && nextCurly === -1) return line;

  const parts: Array<string> = [];
  let cursor = 0;

  while (nextAscii !== -1 || nextCurly !== -1) {
    if (nextAscii !== -1 && (nextCurly === -1 || nextAscii < nextCurly)) {
      const close = line.indexOf('"', nextAscii + 1);
      if (close === -1) {
        nextAscii = -1;
      } else {
        parts.push(line.slice(cursor, nextAscii), " ");
        cursor = close + 1;
        nextAscii = line.indexOf('"', cursor);
        if (nextCurly !== -1 && nextCurly < cursor) {
          nextCurly = line.indexOf(CURLY_OPEN, cursor);
        }
      }
    } else {
      const close = line.indexOf(CURLY_CLOSE, nextCurly + CURLY_OPEN.length);
      if (close === -1) {
        nextCurly = -1;
      } else {
        parts.push(line.slice(cursor, nextCurly), " ");
        cursor = close + CURLY_CLOSE.length;
        nextCurly = line.indexOf(CURLY_OPEN, cursor);
        if (nextAscii !== -1 && nextAscii < cursor) {
          nextAscii = line.indexOf('"', cursor);
        }
      }
    }
  }

  if (cursor === 0) return line;
  parts.push(line.slice(cursor));
  return parts.join("");
}

function lineAnchors(text: string): Array<string> {
  if (!text.includes(":")) return [];
  const anchors: Array<string> = [];
  LINE_ANCHOR_GLOBAL.lastIndex = 0;
  for (
    let match = LINE_ANCHOR_GLOBAL.exec(text);
    match !== null;
    match = LINE_ANCHOR_GLOBAL.exec(text)
  ) {
    const token = match[0];
    anchors.push(token.slice(0, token.lastIndexOf(":")));
  }
  return anchors;
}

const anchorExistsWith = Effect.fnUntraced(function* (
  files: DocsFiles,
  anchor: string,
  folder: string,
) {
  return (yield* files.exists(anchor)) || (yield* files.exists(`${folder}/${anchor}`));
});

export const durableDocScan = Effect.fnUntraced(function* (
  docFiles: ReadonlyArray<string>,
  labels: { readonly findingLabel: string; readonly errorLabel: string },
) {
  const files = yield* AgentDocsFiles;
  return yield* eachGuarded(labels.errorLabel, docFiles, (file) =>
    Effect.gen(function* () {
      const text = yield* readTextWith(files, file, "latin1");
      if (text === null) return [];
      const shown = recordField(file);
      const folder = path.posix.dirname(file);
      const lines: Array<string> = [];
      for (const [number, line] of proseLines(text)) {
        const withoutUrls = line.replace(URL_TEXT, "");
        for (const anchor of lineAnchors(withoutUrls)) {
          if (yield* anchorExistsWith(files, anchor, folder)) {
            lines.push(`${labels.findingLabel} line-anchor ${shown}:${number} (${anchor} exists)`);
          }
        }
        const prose = asciiLower(stripQuoted(withoutUrls.replace(CODE_SPAN, ""))).replace(
          STEP_NUMBER,
          "",
        );
        if (TIME_RELATIVE.test(prose)) {
          lines.push(`${labels.findingLabel} time-relative ${shown}:${number}`);
        }
        if (!prose.includes("verify:") && BARE_COUNT.test(prose)) {
          lines.push(`${labels.findingLabel} bare-count ${shown}:${number}`);
        }
      }
      return lines;
    }),
  );
});
