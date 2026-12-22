import { Clock, Effect, Schema } from "effect";

import { DEPENDENCIES, type ToolId } from "./deps";
import type { Ctx } from "./index";
import { compareCodepoints, isObject, parseJson } from "./jq";
import { payloadText } from "../payload";
import { readCache, readCacheEntries, writeCache, writeCacheEntries } from "./kitDb";
import type { FetchLike, JsonObject } from "./sharedTypes";

let loadedTools: JsonObject | undefined;

function manifest(): JsonObject {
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

const VERSION =
  /^(\d+)(?:\.(\d+)(?:\.(\d+)(?:\.[\da-zA-Z-]+)*)?)?(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

const PADDED_PRERELEASE_NUMBER = /(?:^|\.)0\d+(?:\.|$)/;

function versionParts(version: string): RegExpExecArray | null {
  const parts = VERSION.exec(version.trim());
  if (parts?.[4] !== undefined && PADDED_PRERELEASE_NUMBER.test(parts[4])) return null;
  return parts;
}

function compareDigits(a: string, b: string): number {
  if (a === b) return 0;
  const left = a.replace(/^0+/, "");
  const right = b.replace(/^0+/, "");
  return left.length - right.length || compareCodepoints(left, right);
}

function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const left = a.split(".");
  const right = b.split(".");
  const common = Math.min(left.length, right.length);
  for (let i = 0; i < common; i++) {
    const x = left[i];
    const y = right[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    const order = xNumeric ? compareDigits(x, y) : compareCodepoints(x, y);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

function compareVersions(a: string, b: string): number | undefined {
  const left = versionParts(a);
  const right = versionParts(b);
  if (left === null || right === null) return undefined;
  for (let i = 1; i <= 3; i++) {
    const order = compareDigits(left[i] ?? "0", right[i] ?? "0");
    if (order !== 0) return order;
  }
  return comparePrerelease(left[4], right[4]);
}

export function isNewer(a: string, b: string): boolean {
  if (a === "" || b === "" || a === b) return false;
  const order = compareVersions(a, b);
  return order !== undefined && order > 0;
}

export function belowFloor(installed: string, floor: string): boolean {
  if (installed === "" || floor === "") return false;
  const order = compareVersions(installed, floor);
  if (order !== undefined) return order < 0;

  const coreBeforeOpaqueSuffix = /^(\d+\.\d+\.\d+)[^\d\s]\S*$/.exec(installed.trim())?.[1];
  return coreBeforeOpaqueSuffix !== undefined && isNewer(floor, coreBeforeOpaqueSuffix);
}

export const present = Effect.fn("present")(function* (ctx: Ctx, tool: ToolId) {
  return (yield* ctx.services.deps.probe(tool)).state === "present";
});

function firstLineField(out: string, index: number): string {
  const fields = (out.split("\n")[0] ?? "").trim().split(/[ \t]+/);
  return fields[index === -1 ? fields.length - 1 : index] ?? "";
}

function parseInstalledVersion(tool: ToolId, raw: string): string {
  switch (tool) {
    case "git":
      return firstLineField(raw, 2);
    case "jq":
      return raw.replace(/^jq-/, "");
    case "curl":
      return firstLineField(raw, 1);
    case "bun":
    case "omp": {
      const installed = raw.trim();
      return versionParts(installed) === null ? "" : installed;
    }
    case "npm":
      return raw;
    default:
      return "";
  }
}

export const installedVersion = Effect.fn("installedVersion")(function* (ctx: Ctx, tool: ToolId) {
  return parseInstalledVersion(tool, yield* ctx.services.deps.version(tool));
});

function row(cells: [string, string, string, string, string, string]): string {
  const widths = [28, 9, 14, 9, 9];
  return cells.map((c, i) => (i < widths.length ? c.padEnd(widths[i]) : c)).join(" ");
}

const localRow = Effect.fnUntraced(function* (ctx: Ctx, tool: ToolId) {
  const kind = field(tool, "kind");
  const floor = field(tool, "floor");
  const verified = field(tool, "verified");
  const raw = yield* ctx.services.deps.version(tool);
  const found = raw !== "" || (yield* present(ctx, tool));
  const installed = found ? parseInstalledVersion(tool, raw) : "";
  let status: string;
  if (!found) status = "missing";
  else if (installed === "") status = "unknown";
  else if (belowFloor(installed, floor)) status = "below-floor";
  else status = isNewer(installed, verified) ? "above-verified" : "ok";
  return row([
    tool,
    kind || "-",
    installed || (found ? "?" : "-"),
    floor || "-",
    verified || "-",
    status,
  ]);
});

export const report = Effect.fn("report")(function* (ctx: Ctx) {
  const { echo } = ctx.services.logger;
  yield* echo(row(["TOOL", "KIND", "INSTALLED", "FLOOR", "VERIFIED", "STATUS"]));
  const tools = Object.keys(manifest())
    .filter((tool): tool is ToolId => Object.hasOwn(DEPENDENCIES, tool))
    .sort(compareCodepoints);
  const rows = yield* Effect.forEach(tools, (tool) => localRow(ctx, tool), { concurrency: 6 });
  for (const line of rows) yield* echo(line);
});

export type UpstreamResult = { ok: true; version: string } | { ok: false; reason: string };

export interface UpstreamInputs {
  readonly home: string;
  readonly refresh: boolean;
  readonly now: number;
  readonly fetchImpl?: FetchLike;
  readonly env?: NodeJS.ProcessEnv;
}

const UPSTREAM_CACHE_MS = 24 * 3600_000;

const UPSTREAM_TIMEOUT_MS = 8000;

class UpstreamLookupFailed extends Schema.TaggedError<
  UpstreamLookupFailed,
  { readonly brand: unique symbol }
>()("UpstreamLookupFailed", { reason: Schema.String }) {}

const lookupFailed = (reason: string): UpstreamResult => ({ ok: false, reason });

function upstreamSpec(tool: string): JsonObject | undefined {
  const entry = manifest()[tool];
  const upstream = entry !== undefined && isObject(entry) ? entry["upstream"] : undefined;
  return upstream !== undefined && isObject(upstream) ? upstream : undefined;
}

function upstreamLabel(spec: JsonObject): string {
  const { github } = spec;
  return typeof github === "string" ? `github ${github}` : "-";
}

type FetchedJson = { ok: true; body: JsonObject } | { ok: false; reason: string };

const fetchJson = (
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
): Effect.Effect<FetchedJson, UpstreamLookupFailed> =>
  Effect.tryPromise({
    try: () =>
      fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      }).then<FetchedJson>((response) =>
        response.status !== 200
          ? { ok: false, reason: `HTTP ${response.status}` }
          : response.text().then<FetchedJson>((text) => {
              const body = parseJson(text);
              return body !== undefined && isObject(body)
                ? { ok: true, body }
                : { ok: false, reason: "invalid response" };
            }),
      ),
    catch: (error) =>
      new UpstreamLookupFailed({
        reason: error instanceof Error ? error.message : String(error),
      }),
  });

function lookupUpstream(
  spec: JsonObject,
  fetchImpl: FetchLike,
  env: NodeJS.ProcessEnv,
): Effect.Effect<UpstreamResult, UpstreamLookupFailed> {
  const { github, tagPrefix } = spec;
  if (typeof github !== "string") {
    return Effect.succeed(lookupFailed("no upstream in SoT/toolchain.json"));
  }
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "docks-kit",
  };
  const token = env["GITHUB_TOKEN"] || env["GH_TOKEN"];
  if (token !== undefined && token !== "") headers["Authorization"] = `Bearer ${token}`;
  return fetchJson(
    fetchImpl,
    `https://api.github.com/repos/${github}/releases/latest`,
    headers,
  ).pipe(
    Effect.map((result): UpstreamResult => {
      if (!result.ok) return result;
      const tag = result.body["tag_name"];
      if (typeof tag !== "string") return lookupFailed("invalid response");
      const prefix = typeof tagPrefix === "string" ? tagPrefix : "";
      return tag.startsWith(prefix)
        ? { ok: true, version: tag.slice(prefix.length) }
        : lookupFailed(`unexpected tag ${tag}`);
    }),
  );
}

function fetchUpstreamTool(
  tool: string,
  fetchImpl: FetchLike,
  env: NodeJS.ProcessEnv,
): Effect.Effect<UpstreamResult> {
  const spec = upstreamSpec(tool);
  if (spec === undefined) return Effect.succeed(lookupFailed("no upstream in SoT/toolchain.json"));
  return lookupUpstream(spec, fetchImpl, env).pipe(
    Effect.catchTag("UpstreamLookupFailed", (failed) =>
      Effect.succeed(lookupFailed(failed.reason)),
    ),
  );
}

export const latestUpstream = Effect.fn("latestUpstream")(function* (
  tool: string,
  inputs: UpstreamInputs,
) {
  const { home, refresh, now, fetchImpl = globalThis.fetch, env = process.env } = inputs;
  const key = `upstream:${tool}`;
  if (!refresh) {
    const cached = yield* readCache(home, key, UPSTREAM_CACHE_MS, now);
    if (cached !== undefined) {
      const hit: UpstreamResult = { ok: true, version: cached };
      return hit;
    }
  }
  const startedClock = yield* Clock.currentTimeMillis;
  const result = yield* fetchUpstreamTool(tool, fetchImpl, env);
  if (result.ok) {
    const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - startedClock);
    yield* writeCache(home, key, result.version, now, now + elapsed);
  }
  return result;
});

export const outdatedReport = Effect.fn("outdatedReport")(function* (
  ctx: Ctx,
  options: { readonly refresh: boolean; readonly fetchImpl?: FetchLike },
) {
  const { echo } = ctx.services.logger;
  const tools = Object.keys(manifest()).filter(
    (tool) => field(tool, "verified") !== "" && upstreamSpec(tool) !== undefined,
  );
  const startedAt = yield* Clock.currentTimeMillis;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const cached = options.refresh
    ? new Map<string, string>()
    : yield* readCacheEntries(
        ctx.home,
        tools.map((tool) => `upstream:${tool}`),
        UPSTREAM_CACHE_MS,
        startedAt,
      );
  const outcomes = yield* Effect.forEach(
    tools,
    (tool) => {
      const key = `upstream:${tool}`;
      const hit = cached.get(key);
      if (hit !== undefined) {
        const result: UpstreamResult = { ok: true, version: hit };
        return Effect.succeed({
          key,
          fromCache: true,
          result,
        });
      }
      return fetchUpstreamTool(tool, fetchImpl, process.env).pipe(
        Effect.map((result) => ({ key, fromCache: false, result })),
      );
    },
    { concurrency: "unbounded" },
  );
  const toWrite: Array<readonly [string, string]> = [];
  for (const outcome of outcomes) {
    if (!outcome.fromCache && outcome.result.ok) {
      toWrite.push([outcome.key, outcome.result.version]);
    }
  }
  if (toWrite.length > 0) {
    const writtenAt = yield* Clock.currentTimeMillis;
    yield* writeCacheEntries(ctx.home, toWrite, Math.min(startedAt, writtenAt), writtenAt);
  }
  const lines = [row(["TOOL", "KIND", "VERIFIED", "LATEST", "STATUS", "UPSTREAM"])];
  tools.forEach((tool, index) => {
    const verified = field(tool, "verified");
    const result = outcomes[index].result;
    let latest = "-";
    let status: string;
    if (result.ok) {
      const order = compareVersions(result.version, verified);
      latest = order === undefined ? "?" : result.version;
      status = order === undefined ? "unknown" : order > 0 ? "newer" : "current";
    } else {
      status = `lookup failed: ${result.reason}`;
    }
    const label = upstreamLabel(upstreamSpec(tool) ?? {});
    lines.push(row([tool, field(tool, "kind"), verified, latest, status, label]));
  });
  lines.push("Report only: update a verified pin after testing that release (SoT/toolchain.json).");
  for (const line of lines) yield* echo(line);
  return 0;
});
