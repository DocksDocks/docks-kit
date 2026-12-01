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

/**
 * Pure toggle over config.yml text; edits only `tier.openai`. Only `onTier`
 * counts as on, so any other tier switches to `onTier`.
 */
export function toggleOpenAiTier(configText: string, onTier: OpenAiOnTier): FastToggle {
  const doc = parseDocument(configText);
  const parseError = doc.errors[0];
  if (parseError !== undefined) {
    throw new Error(`Invalid omp config.yml YAML: ${parseError.message}`);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error("omp config.yml root must be a mapping");
  }
  replaceNullTier(doc);
  const tier = doc.get("tier", true);
  if (tier !== undefined && tier !== null && !isMap(tier)) {
    throw new Error("omp config.yml key 'tier' must be a mapping");
  }

  const current = doc.getIn(["tier", "openai"]);
  const previous = typeof current === "string" && current !== "" ? current : FAST_OFF_TIER;
  const next = previous === onTier ? FAST_OFF_TIER : onTier;
  doc.setIn(["tier", "openai"], next);
  return { previous, next, text: doc.toString() };
}

/**
 * omp reads an untagged `tier:`, `tier: null`, or `tier: ~` as an empty
 * mapping, so replace such a value with a map that keeps its comments. omp
 * parses config.yml with Bun's YAML reader, which disagrees with this parser
 * on two null forms, so both stay as they are: an explicit tag (Bun reads
 * `!<tag:yaml.org,2002:null> null` as a string), and an anchor (Bun binds a
 * repeated anchor name differently, so a rewrite could change the value of
 * another key that aliases it).
 */
function replaceNullTier(doc: Document): void {
  const tier = doc.get("tier", true);
  if (!isScalar(tier) || tier.value !== null || tier.tag !== undefined) return;
  if (tier.anchor !== undefined) {
    const anchor = printable(tier.anchor);
    throw new Error(
      `omp config.yml key 'tier' is a null value with YAML anchor &${anchor}, which the toggle does not rewrite; if other keys use *${anchor}, replace each with its value first, then write 'tier: {}' and retry`,
    );
  }
  const map = doc.createNode({});
  map.commentBefore = tier.commentBefore;
  map.comment = tier.comment;
  doc.set("tier", map);
}

/** Escape control characters and line separators, so a diagnostic cannot drive the terminal. */
function printable(text: string): string {
  return text.replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (char) => `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0") ?? ""}`,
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
 * atomic 0600 write. replaceFile writes through a symlinked config.yml, so the
 * link stays.
 */
export function toggleDeployedOpenAiTier(configPath: string, onTier: OpenAiOnTier): FastToggle {
  requireDeployedConfig(configPath);
  const toggle = toggleOpenAiTier(readFileSync(configPath, "utf8"), onTier);
  replaceFile(configPath, toggle.text, { mode: 0o600 });
  return toggle;
}
