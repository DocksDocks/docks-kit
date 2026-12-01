/**
 * `docks-kit --fast` and `docks-kit --ultrafast` toggle omp's OpenAI
 * service tier in the deployed config.yml. `tier.openai: priority` is what
 * omp's `/fast on` selects for OpenAI and OpenAI-Codex models, `ultrafast` is
 * what `/fast ultra` selects, and `none` omits `service_tier`. The SoT does not
 * declare `tier.openai`, so the additive sync merge keeps the toggled value.
 */
import { Context, Effect, FileSystem, Layer, Predicate, Schema } from "effect";
import { isAlias, isMap, isScalar, parseDocument, type Document } from "yaml";

import { replaceFile } from "./atomicWrite";
import { errorMessage } from "./errorText";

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

/** The deployed config.yml does not exist. */
export class ConfigMissing extends Schema.TaggedError<
  ConfigMissing,
  { readonly brand: unique symbol }
>()("ConfigMissing", { message: Schema.String }) {}

/** The kit's YAML parser or omp's reader rejects config.yml. */
export class InvalidConfigYaml extends Schema.TaggedError<
  InvalidConfigYaml,
  { readonly brand: unique symbol }
>()("InvalidConfigYaml", { message: Schema.String }) {}

/** omp reads the root of config.yml as something other than a mapping. */
export class ConfigRootNotMapping extends Schema.TaggedError<
  ConfigRootNotMapping,
  { readonly brand: unique symbol }
>()("ConfigRootNotMapping", { message: Schema.String }) {}

/** omp reads `tier` as a string, a number, a boolean, or a list. */
export class TierNotMapping extends Schema.TaggedError<
  TierNotMapping,
  { readonly brand: unique symbol }
>()("TierNotMapping", { message: Schema.String }) {}

/** The legacy key `serviceTier` sets omp's OpenAI tier. */
export class LegacyServiceTier extends Schema.TaggedError<
  LegacyServiceTier,
  { readonly brand: unique symbol }
>()("LegacyServiceTier", { message: Schema.String }) {}

/** The rewrite would change another setting as omp reads it, or cannot be made. */
export class RewriteChangesSettings extends Schema.TaggedError<
  RewriteChangesSettings,
  { readonly brand: unique symbol }
>()("RewriteChangesSettings", { message: Schema.String }) {}

/** The toggle refuses config.yml and writes nothing; the run exits 2 with `reason.message`. */
export class TierToggleError extends Schema.TaggedError<
  TierToggleError,
  { readonly brand: unique symbol }
>()("TierToggleError", {
  reason: Schema.Union([
    ConfigMissing,
    InvalidConfigYaml,
    ConfigRootNotMapping,
    TierNotMapping,
    LegacyServiceTier,
    RewriteChangesSettings,
  ]),
}) {}

/** The atomic write of config.yml failed; the run exits 1. */
export class ConfigWriteError extends Schema.TaggedError<
  ConfigWriteError,
  { readonly brand: unique symbol }
>()("ConfigWriteError", { message: Schema.String }) {}

/** A YAML reader could not read a document. */
export class YamlReadFailure extends Schema.TaggedError<
  YamlReadFailure,
  { readonly brand: unique symbol }
>()("YamlReadFailure", { message: Schema.String }) {}

/** The YAML reader of omp: `Bun.YAML.parse`, which returns the plain value of a document. */
export class OmpYamlReader extends Context.Service<
  OmpYamlReader,
  { readonly read: (text: string) => Effect.Effect<unknown, YamlReadFailure> }
>()("docks-kit/engine-native/OmpYamlReader") {
  static readonly layer = Layer.succeed(
    OmpYamlReader,
    OmpYamlReader.of({
      read: (text) =>
        Effect.try({
          try: () => Bun.YAML.parse(text),
          catch: (cause) => new YamlReadFailure({ message: errorMessage(cause) }),
        }),
    }),
  );
}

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
 * The `tier.openai` values that omp documents. A diagnostic shows another
 * previous value as `another value`, so text from config.yml cannot drive
 * the terminal.
 */
const KNOWN_OPENAI_TIERS: Readonly<Record<string, true>> = {
  none: true,
  priority: true,
  ultrafast: true,
  auto: true,
  default: true,
  flex: true,
  scale: true,
};

/** The previous tier as a diagnostic shows it. */
export function displayTier(tier: string): string {
  return Object.hasOwn(KNOWN_OPENAI_TIERS, tier) ? tier : "another value";
}

const refuse = (reason: TierToggleError["reason"]) => new TierToggleError({ reason });

/**
 * Pure toggle over config.yml text; edits only `tier.openai`. Only `onTier`
 * counts as on, so any other tier switches to `onTier`. omp's reader
 * classifies `tier` and gives the previous tier, and its reading of the
 * rewrite must equal its old reading with only `tier.openai` changed, because
 * this YAML writer and omp's reader disagree on some anchors, aliases, and
 * tags.
 */
export const toggleOpenAiTier = Effect.fnUntraced(function* (
  configText: string,
  onTier: OpenAiOnTier,
): Effect.fn.Return<FastToggle, TierToggleError, OmpYamlReader> {
  const reader = yield* OmpYamlReader;
  const doc = parseDocument(configText);
  const parseError = doc.errors[0];
  if (parseError !== undefined) {
    return yield* refuse(
      new InvalidConfigYaml({ message: `Invalid omp config.yml YAML: ${parseError.message}` }),
    );
  }
  const read = yield* reader
    .read(configText)
    .pipe(
      Effect.mapError((failure) =>
        refuse(
          new InvalidConfigYaml({ message: `Invalid omp config.yml YAML: ${failure.message}` }),
        ),
      ),
    );
  const before = read ?? {};
  if ((doc.contents !== null && !isMap(doc.contents)) || !Predicate.isObject(before)) {
    return yield* refuse(
      new ConfigRootNotMapping({ message: "omp config.yml root must be a mapping" }),
    );
  }
  const tier = before["tier"];
  if (tier !== undefined && tier !== null && !Predicate.isObject(tier)) {
    return yield* refuse(
      new TierNotMapping({ message: "omp config.yml key 'tier' must be a mapping" }),
    );
  }
  const legacy = before["serviceTier"];
  if (
    Predicate.isString(legacy) &&
    Object.hasOwn(LEGACY_OPENAI_SERVICE_TIERS, legacy) &&
    !(Predicate.isObject(tier) && "openai" in tier)
  ) {
    return yield* refuse(
      new LegacyServiceTier({
        message:
          "omp config.yml sets the OpenAI tier through the legacy key 'serviceTier'; replace it with the tier values that omp derives from it (for each provider it sets), replace each alias of serviceTier with its value, then retry",
      }),
    );
  }

  const current = Predicate.isObject(tier) ? tier["openai"] : undefined;
  const previous = Predicate.isString(current) && current !== "" ? current : FAST_OFF_TIER;
  const next = previous === onTier ? FAST_OFF_TIER : onTier;
  const refusal = refuse(
    new RewriteChangesSettings({
      message: `omp config.yml cannot be rewritten without changing other settings that omp reads (a YAML anchor, alias, or tag that the parsers read differently); first replace each alias of an anchor on tier with its value, then set tier.openai to ${next} by hand`,
    }),
  );

  const text = yield* Effect.try({
    try: () => {
      if (tier === null) replaceNullTier(doc);
      doc.setIn(["tier", "openai"], next);
      return doc.toString();
    },
    catch: () => refusal,
  });
  const after = yield* reader.read(text).pipe(Effect.mapError(() => refusal));
  const expected = { ...before, tier: { ...(Predicate.isObject(tier) ? tier : {}), openai: next } };
  if (!sameValue(after, expected)) return yield* refusal;
  return { previous, next, text };
});

/**
 * omp reads this `tier` as null, which it treats as no tier setting, so
 * replace the node with a map that keeps the comments of a scalar or alias.
 */
function replaceNullTier(doc: Document): void {
  const node = doc.get("tier", true);
  const map = doc.createNode({});
  if (isScalar(node) || isAlias(node)) {
    map.commentBefore = node.commentBefore;
    map.comment = node.comment;
  }
  doc.set("tier", map);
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
  if (!Predicate.isObjectOrArray(a) || !Predicate.isObjectOrArray(b)) return false;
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
  const keys = Object.keys(a);
  const otherKeys = Object.keys(b);
  return (
    keys.length === otherKeys.length &&
    keys.every((key, index) => otherKeys[index] === key && sameValue(a[key], b[key], pairing))
  );
}

/** Refuse the toggle when the deployed config.yml is missing. */
export const requireDeployedConfig = Effect.fn("requireDeployedConfig")(function* (
  configPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(configPath))) {
    return yield* refuse(
      new ConfigMissing({ message: `${configPath} does not exist; run 'docks-kit sync' first` }),
    );
  }
});

/**
 * Toggle `tier.openai` to or from `onTier` in the deployed config.yml with an
 * atomic 0600 write, checked against omp's reader. replaceFile writes through
 * a symlinked config.yml, so the link stays.
 */
export const toggleDeployedOpenAiTier = Effect.fn("toggleDeployedOpenAiTier")(function* (
  configPath: string,
  onTier: OpenAiOnTier,
) {
  yield* requireDeployedConfig(configPath);
  const fs = yield* FileSystem.FileSystem;
  const toggle = yield* toggleOpenAiTier(yield* fs.readFileString(configPath), onTier);
  yield* Effect.try({
    try: () => replaceFile(configPath, toggle.text, { mode: 0o600 }),
    catch: (cause) => new ConfigWriteError({ message: errorMessage(cause) }),
  });
  return toggle;
});
