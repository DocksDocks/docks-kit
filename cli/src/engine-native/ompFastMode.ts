import { Context, Effect, FileSystem, Layer, Option, Predicate, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { isAlias, isMap, isScalar, parseDocument, type Document } from "yaml";

import { replaceFile } from "./atomicWrite";
import { errorMessage } from "./errorText";
import { nodeError, pathMissing } from "./fileText";

export const FAST_ON_TIER = "priority";
export const ULTRAFAST_ON_TIER = "ultrafast";
const FAST_OFF_TIER = "none";

export type OpenAiOnTier = typeof FAST_ON_TIER | typeof ULTRAFAST_ON_TIER;

export interface FastToggle {
  readonly previous: string;
  readonly next: OpenAiOnTier | typeof FAST_OFF_TIER;
  readonly text: string;
}

class ConfigMissing extends Schema.TaggedError<ConfigMissing, { readonly brand: unique symbol }>()(
  "ConfigMissing",
  { message: Schema.String },
) {}

class InvalidConfigYaml extends Schema.TaggedError<
  InvalidConfigYaml,
  { readonly brand: unique symbol }
>()("InvalidConfigYaml", { message: Schema.String }) {}

class ConfigRootNotMapping extends Schema.TaggedError<
  ConfigRootNotMapping,
  { readonly brand: unique symbol }
>()("ConfigRootNotMapping", { message: Schema.String }) {}

class TierNotMapping extends Schema.TaggedError<
  TierNotMapping,
  { readonly brand: unique symbol }
>()("TierNotMapping", { message: Schema.String }) {}

class LegacyServiceTier extends Schema.TaggedError<
  LegacyServiceTier,
  { readonly brand: unique symbol }
>()("LegacyServiceTier", { message: Schema.String }) {}

class RewriteChangesSettings extends Schema.TaggedError<
  RewriteChangesSettings,
  { readonly brand: unique symbol }
>()("RewriteChangesSettings", { message: Schema.String }) {}

class ConfigChanged extends Schema.TaggedError<ConfigChanged, { readonly brand: unique symbol }>()(
  "ConfigChanged",
  { message: Schema.String },
) {}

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
    ConfigChanged,
  ]),
}) {}

class ConfigWriteError extends Schema.TaggedError<
  ConfigWriteError,
  { readonly brand: unique symbol }
>()("ConfigWriteError", { message: Schema.String }) {}

export class YamlReadFailure extends Schema.TaggedError<
  YamlReadFailure,
  { readonly brand: unique symbol }
>()("YamlReadFailure", { message: Schema.String }) {}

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

const LEGACY_OPENAI_SERVICE_TIERS: Readonly<Record<string, true>> = {
  priority: true,
  "openai-only": true,
  auto: true,
  default: true,
  flex: true,
  scale: true,
};

const KNOWN_OPENAI_TIERS: Readonly<Record<string, true>> = {
  none: true,
  priority: true,
  ultrafast: true,
  auto: true,
  default: true,
  flex: true,
  scale: true,
};

export function displayTier(tier: string): string {
  return Object.hasOwn(KNOWN_OPENAI_TIERS, tier) ? tier : "another value";
}

const refuse = (reason: TierToggleError["reason"]) => new TierToggleError({ reason });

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

function replaceNullTier(doc: Document): void {
  const node = doc.get("tier", true);
  const map = doc.createNode({});
  if (isScalar(node) || isAlias(node)) {
    map.commentBefore = node.commentBefore;
    map.comment = node.comment;
  }
  doc.set("tier", map);
}

function sameValue(left: unknown, right: unknown): boolean {
  const leftToRight = new Map<object, object>();
  const rightToLeft = new Map<object, object>();
  const pending: Array<readonly [unknown, unknown]> = [[left, right]];
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [a, b] = pair;
    if (Object.is(a, b)) continue;
    if (!Predicate.isObjectOrArray(a) || !Predicate.isObjectOrArray(b)) return false;
    const partner = leftToRight.get(a);
    if (partner !== undefined || rightToLeft.has(b)) {
      if (partner !== b || rightToLeft.get(b) !== a) return false;
      continue;
    }
    leftToRight.set(a, b);
    rightToLeft.set(b, a);
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    const otherKeys = Object.keys(b);
    if (keys.length !== otherKeys.length) return false;
    for (const [index, key] of keys.entries()) {
      if (otherKeys[index] !== key) return false;
      const x: unknown = Reflect.get(a, key);
      const y: unknown = Reflect.get(b, key);
      if (Object.is(x, y)) continue;
      if (!Predicate.isObjectOrArray(x) || !Predicate.isObjectOrArray(y)) return false;
      pending.push([x, y]);
    }
  }
  return true;
}

const missingConfig = (configPath: string) =>
  refuse(
    new ConfigMissing({ message: `${configPath} does not exist; run 'docks-kit sync' first` }),
  );

export const requireDeployedConfig = Effect.fn("requireDeployedConfig")(function* (
  configPath: string,
) {
  const fs = yield* FileSystem.FileSystem;

  const present = yield* fs
    .exists(configPath)
    .pipe(
      Effect.catchTag("PlatformError", (error) =>
        pathMissing(error) ? Effect.succeed(false) : Effect.fail(error),
      ),
    );
  if (!present) return yield* missingConfig(configPath);
  return undefined;
});

interface ConfigIdentity {
  readonly target: string;
  readonly type: string;
  readonly dev: bigint;
  readonly ino: bigint | undefined;
  readonly mtimeMs: number | undefined;
}

function identityFields(info: {
  readonly dev: bigint;
  readonly ino: Option.Option<bigint>;
  readonly mtime: Option.Option<Date>;
}) {
  return {
    dev: info.dev,
    ino: Option.getOrUndefined(info.ino),
    mtimeMs: Option.getOrUndefined(info.mtime)?.getTime(),
  };
}

function sameIdentity(before: ConfigIdentity, now: ConfigIdentity): boolean {
  return (
    before.target === now.target &&
    now.type === "File" &&
    before.dev === now.dev &&
    before.ino === now.ino &&
    before.mtimeMs === now.mtimeMs
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

export const toggleDeployedOpenAiTier = Effect.fn("toggleDeployedOpenAiTier")(function* (
  configPath: string,
  onTier: OpenAiOnTier,
) {
  const fs = yield* FileSystem.FileSystem;
  const missingAsRefusal = <A>(read: Effect.Effect<A, PlatformError>) =>
    read.pipe(
      Effect.catchTag(
        "PlatformError",
        (error): Effect.Effect<never, PlatformError | TierToggleError> =>
          pathMissing(error) ? Effect.fail(missingConfig(configPath)) : Effect.fail(error),
      ),
    );
  const changed = refuse(
    new ConfigChanged({
      message: `${configPath} changed while the toggle checked it; run the toggle again`,
    }),
  );

  const goneAsChange = <A>(read: Effect.Effect<A, PlatformError>) =>
    read.pipe(
      Effect.catchTag(
        "PlatformError",
        (error): Effect.Effect<never, PlatformError | TierToggleError> =>
          pathMissing(error) ? Effect.fail(changed) : Effect.fail(error),
      ),
    );

  const identityOf = Effect.gen(function* () {
    const target = yield* missingAsRefusal(fs.realPath(configPath));
    const info = yield* goneAsChange(fs.lstat(target));
    const live = yield* goneAsChange(fs.stat(configPath));
    const targetNow = yield* goneAsChange(fs.realPath(configPath));
    const identity: ConfigIdentity = { target, type: info.type, ...identityFields(info) };
    const now = identityFields(live);
    if (
      targetNow !== target ||
      identity.dev !== now.dev ||
      identity.ino !== now.ino ||
      identity.mtimeMs !== now.mtimeMs
    ) {
      return yield* changed;
    }
    return identity;
  });

  const identity = yield* identityOf;
  const bytes = yield* missingAsRefusal(fs.readFile(identity.target));

  const toggle = yield* toggleOpenAiTier(new TextDecoder().decode(bytes), onTier);

  const unchanged = Effect.map(identityOf, (now) => sameIdentity(identity, now));
  if (!(yield* unchanged)) return yield* changed;
  const bytesNow = yield* missingAsRefusal(fs.readFile(identity.target)).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.flatMap(unchanged, (same): Effect.Effect<never, PlatformError | TierToggleError> =>
        same ? Effect.fail(error) : Effect.fail(changed),
      ),
    ),
  );
  if (!(yield* unchanged) || !sameBytes(bytes, bytesNow)) return yield* changed;
  yield* replaceFile(identity.target, toggle.text, { mode: 0o600 }).pipe(
    Effect.mapError((error) => new ConfigWriteError({ message: errorMessage(nodeError(error)) })),
  );
  return toggle;
});
