import { payloadText } from "../payload";
import { isObject, parseJson } from "../runtime/jq";
import type { JsonObject } from "../runtime/sharedTypes";

let loadedTools: JsonObject | undefined;

export function manifest(): JsonObject {
  if (loadedTools !== undefined) return loadedTools;
  const doc = parseJson(payloadText("SoT/toolchain.json"));
  const tools = doc !== undefined && isObject(doc) ? doc["tools"] : undefined;
  loadedTools = tools !== undefined && isObject(tools) ? tools : {};
  return loadedTools;
}

export function field(tool: string, name: string): string {
  const entry = manifest()[tool];
  if (entry === undefined || !isObject(entry)) return "";
  const v = entry[name];
  if (v === undefined || v === null) return "";
  if (typeof v !== "object") return String(v);
  if (Array.isArray(v)) return Array.prototype.toString.call(v);
  if (v.toString !== Object.prototype.toString) {
    throw new TypeError("Cannot convert object to primitive value");
  }
  return Object.prototype.toString.call(v);
}
