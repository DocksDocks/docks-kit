import type { JsonObject } from "./sharedTypes";

export type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };

export function isObject(v: Json): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function compareCodepoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const ra = ia.next();
    const rb = ib.next();
    if (ra.done && rb.done) return 0;
    if (ra.done) return -1;
    if (rb.done) return 1;
    const ca = ra.value.codePointAt(0)!;
    const cb = rb.value.codePointAt(0)!;
    if (ca !== cb) return ca - cb;
  }
}

function isParsedJson(value: unknown): value is Json {
  const pending: Array<unknown> = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (
      item === null ||
      typeof item === "boolean" ||
      typeof item === "number" ||
      typeof item === "string"
    ) {
      continue;
    }
    let children: ReadonlyArray<unknown>;
    if (Array.isArray(item)) children = item;
    else if (typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      children = Object.values(item);
    } else return false;
    for (const child of children) pending.push(child);
  }
  return true;
}

export function parseJson(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isParsedJson(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
