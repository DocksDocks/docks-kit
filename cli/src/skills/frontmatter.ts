import { type Document, isMap, isScalar, parseDocument, type YAMLError } from "yaml";

import { errorMessage } from "../engine-native/errorText";

export type FrontmatterMapping = { readonly [key: string]: unknown };

export type Extracted =
  | { readonly ok: true; readonly text: string; readonly body: string }
  | { readonly ok: false; readonly error: string };

export type Parsed =
  | {
      readonly ok: true;
      readonly value: FrontmatterMapping;
      readonly document: Document.Parsed;
      readonly duplicateKeys: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly error: string };

export type Frontmatter =
  | {
      readonly ok: true;
      readonly value: FrontmatterMapping;
      readonly document: Document.Parsed;
      readonly duplicateKeys: ReadonlyArray<string>;
      readonly body: string;
    }
  | { readonly ok: false; readonly error: string };

const isMapping = (value: unknown): value is FrontmatterMapping =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function extractFrontmatter(content: string): Extracted {
  const lines = content.split(/\r?\n/);
  if (lines[0] !== "---") {
    return { ok: false, error: "the file must start with the YAML frontmatter fence ---" };
  }
  const end = lines.findIndex((line, index) => index > 0 && line === "---");
  if (end === -1) return { ok: false, error: "the frontmatter fence is not closed" };
  return {
    ok: true,
    text: lines.slice(1, end).join("\n"),
    body: lines.slice(end + 1).join("\n"),
  };
}

export function parseFrontmatter(text: string): Parsed {
  const document = parseDocument(text, {
    prettyErrors: true,
    strict: true,
    uniqueKeys: true,
    stringKeys: true,
  });
  const firstLine = (error: YAMLError): string => error.message.split("\n", 1)[0].replace(/:$/, "");
  const errors = document.errors.filter((error) => error.code !== "DUPLICATE_KEY");
  if (errors.length > 0) return { ok: false, error: errors.map(firstLine).join("; ") };
  const duplicateKeys = document.errors.map(firstLine);
  let value: unknown;
  try {
    value = document.toJS();
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  if (value === null) return { ok: true, value: {}, document, duplicateKeys };
  if (!isMapping(value)) return { ok: false, error: "frontmatter must be a YAML mapping/object" };
  return { ok: true, value, document, duplicateKeys };
}

export function readFrontmatter(content: string): Frontmatter {
  const extracted = extractFrontmatter(content);
  if (!extracted.ok) return extracted;
  const parsed = parseFrontmatter(extracted.text);
  if (!parsed.ok) return { ok: false, error: `invalid YAML frontmatter: ${parsed.error}` };
  return { ...parsed, body: extracted.body };
}

export const mappingField = (
  value: FrontmatterMapping,
  key: string,
): FrontmatterMapping | undefined => {
  const field = value[key];
  return isMapping(field) ? field : undefined;
};

export const fieldNode = (document: Document.Parsed, key: string): unknown => {
  if (!isMap(document.contents)) return undefined;
  const { items } = document.contents;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const pair = items[i];
    if (isScalar(pair.key) && pair.key.value === key) return pair.value;
  }
  return undefined;
};
