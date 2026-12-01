/**
 * `docks-kit omp --fast` and `docks-kit omp --ultrafast` toggle omp's OpenAI
 * service tier in the deployed config.yml. `tier.openai: priority` is what
 * omp's `/fast on` selects for OpenAI and OpenAI-Codex models, `ultrafast` is
 * what `/fast ultra` selects, and `none` omits `service_tier`. The SoT does not
 * declare `tier.openai`, so the additive sync merge keeps the toggled value.
 */
import { existsSync, readFileSync } from "node:fs";
import { isMap, isScalar, parseDocument, type Document } from "yaml";

import { replaceFile } from "./atomicWrite";

export const FAST_ON_TIER = "priority";
export const ULTRAFAST_ON_TIER = "ultrafast";
export const FAST_OFF_TIER = "none";

/** A `tier.openai` value that a toggle turns on. */
export type OpenAiOnTier = typeof FAST_ON_TIER | typeof ULTRAFAST_ON_TIER;

export interface FastToggle {
  /** The deployed `tier.openai` value before the toggle; omp's default `none` when unset. */
  readonly previous: string;
  readonly next: OpenAiOnTier | typeof FAST_OFF_TIER;
  readonly text: string;
}

/** A YAML reader that returns the plain value of a document; omp reads config.yml with `Bun.YAML.parse`. */
export type YamlReader = (text: string) => unknown;

/**
 * The legacy `serviceTier` values from which omp's settings migration
 * derives `tier.openai` when `tier` has no `openai` key (omp 19.2.1
 * `config/settings.ts`). omp drops every other value.
 */
const LEGACY_OPENAI_SERVICE_TIERS: Readonly<Record<string, true>> = {
  priority: true,
  "openai-only": true,
  auto: true,
  default: true,
  flex: true,
  scale: true,
};

/**
 * Pure toggle over config.yml text; edits only `tier.openai`. Only `onTier`
 * counts as on, so any other tier switches to `onTier`. `readYaml` is omp's
 * reader: it classifies `tier` and gives the previous tier, and its reading
 * of the rewrite must equal its old reading with only `tier.openai` changed,
 * because this YAML writer and omp's reader disagree on some anchors,
 * aliases, and tags.
 */
export function toggleOpenAiTier(
  configText: string,
  onTier: OpenAiOnTier,
  readYaml: YamlReader,
): FastToggle {
  const doc = parseDocument(configText);
  const parseError = doc.errors[0];
  if (parseError !== undefined) {
    throw new Error(`Invalid omp config.yml YAML: ${parseError.message}`);
  }
  const before = readYaml(configText) ?? {};
  if ((doc.contents !== null && !isMap(doc.contents)) || !isRecord(before)) {
    throw new Error("omp config.yml root must be a mapping");
  }
  const tier = before["tier"];
  if (tier !== undefined && tier !== null && !isRecord(tier)) {
    throw new Error("omp config.yml key 'tier' must be a mapping");
  }
  const legacy = before["serviceTier"];
  if (
    typeof legacy === "string" &&
    Object.hasOwn(LEGACY_OPENAI_SERVICE_TIERS, legacy) &&
    !(isRecord(tier) && "openai" in tier)
  ) {
    throw new Error(
      "omp config.yml sets the OpenAI tier through the legacy key 'serviceTier'; replace it with the tier values that omp derives from it (for each provider it sets), replace each alias of serviceTier with its value, then retry",
    );
  }

  const current = isRecord(tier) ? tier["openai"] : undefined;
  const previous = typeof current === "string" && current !== "" ? current : FAST_OFF_TIER;
  const next = previous === onTier ? FAST_OFF_TIER : onTier;
  const refusal = new Error(
    `omp config.yml cannot be rewritten without changing other settings that omp reads (a YAML anchor, alias, or tag that the parsers read differently); first replace each alias of an anchor on tier with its value, then set tier.openai to ${next} by hand`,
  );

  let text: string;
  let after: unknown;
  try {
    if (tier === null) replaceNullTier(doc);
    doc.setIn(["tier", "openai"], next);
    text = doc.toString();
    after = readYaml(text);
  } catch {
    throw refusal;
  }
  const expected = { ...before, tier: { ...(isRecord(tier) ? tier : {}), openai: next } };
  if (!sameValue(after, expected)) throw refusal;
  return { previous, next, text };
}

/**
 * omp reads this `tier` as null, which it treats as no tier setting, so
 * replace the node with a map that keeps the comments of a scalar.
 */
function replaceNullTier(doc: Document): void {
  const node = doc.get("tier", true);
  const map = doc.createNode({});
  if (isScalar(node)) {
    map.commentBefore = node.commentBefore;
    map.comment = node.comment;
  }
  doc.set("tier", map);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The objects of two readings that a comparison has paired, in both directions. */
interface Pairing {
  readonly leftToRight: Map<object, object>;
  readonly rightToLeft: Map<object, object>;
}

/**
 * Deep equality of two YAML readings: `Object.is` for scalars, so `.inf`,
 * `.nan`, and `-0` compare exactly; mapping keys in order, because omp reads
 * some maps (retry fallback chains) by their order; and the same sharing,
 * because an alias shares one object between settings and omp's settings
 * migration can change a shared object in place. Each object pairs with one
 * object of the other reading in both directions, which also ends the walk
 * at a cyclic alias.
 */
function sameValue(
  a: unknown,
  b: unknown,
  pairing: Pairing = { leftToRight: new Map(), rightToLeft: new Map() },
): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const partner = pairing.leftToRight.get(a);
  if (partner !== undefined || pairing.rightToLeft.has(b)) {
    return partner === b && pairing.rightToLeft.get(b) === a;
  }
  pairing.leftToRight.set(a, b);
  pairing.rightToLeft.set(b, a);
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameValue(item, b[index], pairing))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  const otherKeys = Object.keys(right);
  return (
    keys.length === otherKeys.length &&
    keys.every(
      (key, index) => otherKeys[index] === key && sameValue(left[key], right[key], pairing),
    )
  );
}

/** Throw the error of the toggle when the deployed config.yml is missing. */
export function requireDeployedConfig(configPath: string): void {
  if (!existsSync(configPath)) {
    throw new Error(`${configPath} does not exist; run 'docks-kit sync' first`);
  }
}

/**
 * Toggle `tier.openai` to or from `onTier` in the deployed config.yml with an
 * atomic 0600 write, checked against `Bun.YAML.parse`, the reader of omp and
 * of the Bun runtime that runs the CLI. replaceFile writes through a
 * symlinked config.yml, so the link stays.
 */
export function toggleDeployedOpenAiTier(configPath: string, onTier: OpenAiOnTier): FastToggle {
  requireDeployedConfig(configPath);
  const toggle = toggleOpenAiTier(readFileSync(configPath, "utf8"), onTier, Bun.YAML.parse);
  replaceFile(configPath, toggle.text, { mode: 0o600 });
  return toggle;
}
