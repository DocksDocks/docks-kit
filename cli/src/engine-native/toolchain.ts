/**
 * Verified-version-floor layer over SoT/toolchain.json. Probe commands spawn
 * deterministic argv arrays and are covered by golden regression cases.
 *
 * The passes are Effects. Their calls into the logger and the kit store
 * (`kitDb.ts`), which a later child of plan #290 moves, run through the
 * bridge; the upstream request runs in one `Effect.tryPromise`.
 */
import { Clock, Effect, Schema } from "effect";

import { bridgeSync } from "./bridge";
import type { ToolId } from "./deps";
import type { Ctx } from "./index";
import { compareCodepoints, isObject, parseJson } from "./jq";
import { payloadText } from "../payload";
import { hostOs } from "./os";
import { readCache, writeCache } from "./kitDb";
import type { FetchLike, JsonObject } from "./sharedTypes";

function manifest(): JsonObject {
  const doc = parseJson(payloadText("SoT/toolchain.json"));
  const tools = doc !== undefined && isObject(doc) ? doc["tools"] : undefined;
  return tools !== undefined && isObject(tools) ? tools : {};
}

export function field(tool: string, name: string): string {
  const entry = manifest()[tool];
  if (entry === undefined || !isObject(entry)) return "";
  const v = entry[name];
  return v === undefined || v === null ? "" : String(v);
}

/** toolchain::_is_newer — numeric per dotted field, GNU-sort last-resort tie-break. */
export function isNewer(a: string, b: string): boolean {
  if (a === "" || b === "" || a === b) return false;
  const fa = a.split(".");
  const fb = b.split(".");
  for (let i = 0; i < 3; i++) {
    const na = parseInt(fa[i] ?? "", 10) || 0;
    const nb = parseInt(fb[i] ?? "", 10) || 0;
    if (na !== nb) return na > nb;
  }
  return compareCodepoints(a, b) > 0;
}

/**
 * A readable installed version strictly older than the manifest floor. The
 * doctor row and `toolchain ensure` must agree on that judgement, so both ask
 * here rather than re-deriving it.
 */
export function belowFloor(installed: string, floor: string): boolean {
  return installed !== "" && floor !== "" && isNewer(floor, installed);
}

export const present = Effect.fn("present")(function* (ctx: Ctx, tool: ToolId) {
  return (yield* ctx.services.deps.probe(tool)).state === "present";
});

function firstLineField(out: string, index: number): string {
  const fields = (out.split("\n")[0] ?? "").trim().split(/[ \t]+/);
  return fields[index === -1 ? fields.length - 1 : index] ?? "";
}

export const installedVersion = Effect.fn("installedVersion")(function* (ctx: Ctx, tool: ToolId) {
  const version = () => ctx.services.deps.version(tool);
  switch (tool) {
    case "git":
      return firstLineField(yield* version(), 2);
    case "jq":
      return (yield* version()).replace(/^jq-/, "");
    case "curl":
      return firstLineField(yield* version(), 1);
    case "bun":
    case "omp":
    case "npm":
      return yield* version();
    default:
      return "";
  }
});

function row(cells: [string, string, string, string, string, string]): string {
  const widths = [28, 9, 14, 9, 9];
  return cells.map((c, i) => (i < widths.length ? c.padEnd(widths[i]!) : c)).join(" ");
}

export const report = Effect.fn("report")(function* (ctx: Ctx) {
  const { echo } = ctx.services.logger;
  yield* bridgeSync("logger", () =>
    echo(row(["TOOL", "KIND", "INSTALLED", "FLOOR", "VERIFIED", "STATUS"])),
  );
  const pn = ctx.services.platform.name();
  const platformOs = hostOs(pn).toolchainOs;
  for (const tool of Object.keys(manifest()).sort(compareCodepoints)) {
    const os = field(tool, "os");
    if (os !== "" && platformOs !== "" && os !== platformOs) continue;
    const kind = field(tool, "kind");
    const floor = field(tool, "floor");
    const verified = field(tool, "verified");
    const dash = (v: string): string => (v !== "" ? v : "-");
    let installed: string;
    let status: string;
    const toolId = tool as ToolId;
    if (yield* present(ctx, toolId)) {
      installed = yield* installedVersion(ctx, toolId);
      status = installed === "" ? "unknown" : "ok";
      if (belowFloor(installed, floor)) {
        status = "below-floor";
      } else if (verified !== "" && installed !== "" && isNewer(installed, verified)) {
        status = "above-verified";
      }
      installed = installed !== "" ? installed : "?";
    } else {
      installed = "-";
      status = "missing";
    }
    const cells = row([tool, dash(kind), installed, dash(floor), dash(verified), status]);
    yield* bridgeSync("logger", () => echo(cells));
  }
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

/** The one deadline of an upstream request: it covers the response and the body read. */
const UPSTREAM_TIMEOUT_MS = 8000;

/** The upstream request or its body read failed; `reason` is the text of the row. */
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

/**
 * The JSON body of `url`. The request and the body read run under one
 * deadline; a rejection of either, such as the timeout, fails with the
 * message of the error.
 */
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

/**
 * Newest upstream release for one manifest tool; successes cache 24 h in
 * kit.db. A failed lookup is a result with its reason, so it never fails the
 * Effect.
 */
export const latestUpstream = Effect.fn("latestUpstream")(function* (
  tool: string,
  inputs: UpstreamInputs,
) {
  const { home, refresh, now, fetchImpl = globalThis.fetch, env = process.env } = inputs;
  const key = `upstream:${tool}`;
  if (!refresh) {
    const cached = yield* bridgeSync("readCache", () =>
      readCache(home, key, UPSTREAM_CACHE_MS, now),
    );
    if (cached !== undefined) {
      const hit: UpstreamResult = { ok: true, version: cached };
      return hit;
    }
  }
  const spec = upstreamSpec(tool);
  if (spec === undefined) return lookupFailed("no upstream in SoT/toolchain.json");
  const result = yield* lookupUpstream(spec, fetchImpl, env).pipe(
    Effect.catchTag("UpstreamLookupFailed", (failed) =>
      Effect.succeed(lookupFailed(failed.reason)),
    ),
  );
  if (result.ok) yield* bridgeSync("writeCache", () => writeCache(home, key, result.version, now));
  return result;
});

/**
 * Compare each verified pin with the newest upstream release. Report only.
 * The lookups run at the same time; each one recovers its own lookup
 * failure, so one failed lookup does not stop another.
 */
export const outdatedReport = Effect.fn("outdatedReport")(function* (
  ctx: Ctx,
  options: { readonly refresh: boolean; readonly fetchImpl?: FetchLike },
) {
  const { echo } = ctx.services.logger;
  const tools = Object.keys(manifest()).filter(
    (tool) => field(tool, "verified") !== "" && upstreamSpec(tool) !== undefined,
  );
  const now = yield* Clock.currentTimeMillis;
  const results = yield* Effect.all(
    tools.map((tool) =>
      latestUpstream(tool, {
        home: ctx.home,
        refresh: options.refresh,
        now,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      }),
    ),
    { concurrency: "unbounded" },
  );
  const lines = [row(["TOOL", "KIND", "VERIFIED", "LATEST", "STATUS", "UPSTREAM"])];
  tools.forEach((tool, index) => {
    const verified = field(tool, "verified");
    const result = results[index]!;
    let latest = "-";
    let status: string;
    if (result.ok) {
      latest = result.version;
      status = isNewer(latest, verified) ? "newer" : "current";
    } else {
      status = `lookup failed: ${result.reason}`;
    }
    const label = upstreamLabel(upstreamSpec(tool) ?? {});
    lines.push(row([tool, field(tool, "kind"), verified, latest, status, label]));
  });
  lines.push("Report only: update a verified pin after testing that release (SoT/toolchain.json).");
  for (const line of lines) yield* bridgeSync("logger", () => echo(line));
  return 0;
});
