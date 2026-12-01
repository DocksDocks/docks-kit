/**
 * `docks-kit --fast` and `docks-kit --ultrafast` toggle omp's OpenAI
 * service tier in the deployed config.yml. `tier.openai: priority` is what
 * omp's `/fast on` selects for OpenAI and OpenAI-Codex models, `ultrafast` is
 * what `/fast ultra` selects, and `none` omits `service_tier`. The SoT does not
 * declare `tier.openai`, so the additive sync merge keeps the toggled value.
 */
import { Context, Effect, FileSystem, Layer, Option, Predicate, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";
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

/** Another writer changed config.yml, or the target of its link, while the toggle checked it. */
export class ConfigChanged extends Schema.TaggedError<
  ConfigChanged,
  { readonly brand: unique symbol }
>()("ConfigChanged", { message: Schema.String }) {}

/** The toggle refuses config.yml and leaves it unchanged; the run exits 2 with `reason.message`. */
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

/**
 * Deep equality of two YAML readings: `Object.is` for scalars, so `.inf`,
 * `.nan`, and `-0` compare exactly; mapping keys in order, because omp reads
 * some maps (retry fallback chains) by their order; and the same sharing,
 * because an alias shares one object between settings and omp's settings
 * migration can change a shared object in place. Each object pairs with one
 * object of the other reading in both directions, which also ends the walk
 * at a cyclic alias. The walk keeps its own list of pending pairs, so a long
 * alias chain cannot exhaust the call stack.
 */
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
      const x = (a as Record<string, unknown>)[key];
      const y = (b as Record<string, unknown>)[key];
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

/**
 * True when a folder of the path is not a folder (`ENOTDIR`). The Effect file
 * system reports that as `BadResource`, with the system error as its cause.
 */
function notADirectory(error: PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "BadResource" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOTDIR"
  );
}

/** True when the path names no file now: it is missing, or a folder of it is not a folder. */
function pathMissing(error: PlatformError): boolean {
  return error.reason._tag === "NotFound" || notADirectory(error);
}

/** Refuse the toggle when the deployed config.yml is missing. */
export const requireDeployedConfig = Effect.fn("requireDeployedConfig")(function* (
  configPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // `exists` is false for a missing path, and fails on a folder that is a file.
  const present = yield* fs
    .exists(configPath)
    .pipe(
      Effect.catchTag("PlatformError", (error) =>
        notADirectory(error) ? Effect.succeed(false) : Effect.fail(error),
      ),
    );
  if (!present) return yield* missingConfig(configPath);
});

/** The file that config.yml names, with its type, identity, and time. */
interface ConfigIdentity {
  readonly target: string;
  readonly type: string;
  readonly dev: bigint;
  readonly ino: bigint | undefined;
  readonly mtimeMs: number | undefined;
}

/** The identity and time of the file that a `stat` or `lstat` result describes. */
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

/** True when `now` names the same regular file, unchanged in identity and time. */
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

/**
 * Toggle `tier.openai` to or from `onTier` in the deployed config.yml with an
 * atomic 0600 write, checked against omp's reader. The toggle resolves a
 * symlinked config.yml and writes its target, so the link stays.
 *
 * Each identity check resolves the link with `realPath`, reads the type,
 * identity, and time of its target with `lstat`, reads them again through
 * config.yml with `stat`, which follows the link as omp does, and resolves the
 * link once more. A retarget or a replace that a check sees gives another
 * file, time, or path and refuses with `ConfigChanged`, also in the first
 * check, before the toggle parses anything; the second `realPath` also sees a
 * move to a hard link of the same file. The toggle runs one check before it
 * reads the bytes, one before it reads them again, and one after, and refuses
 * each change that these checks detect. A path that names no file (missing, or
 * a folder of it that is not a folder) at the first `realPath` of a check is
 * `ConfigMissing`; a file that goes away later in the same check is
 * `ConfigChanged`.
 *
 * The last check leaves two windows before the rename: a save of the file
 * after its `stat` is overwritten, and after its last `realPath` a retarget of
 * the link gets the old target written. omp shares no lock with the kit.
 */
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
  // After the link resolved, a file that goes away is a change.
  const goneAsChange = <A>(read: Effect.Effect<A, PlatformError>) =>
    read.pipe(
      Effect.catchTag(
        "PlatformError",
        (error): Effect.Effect<never, PlatformError | TierToggleError> =>
          pathMissing(error) ? Effect.fail(changed) : Effect.fail(error),
      ),
    );
  // The file that config.yml names now, with its type, identity, and time.
  // The `stat` through config.yml sees a retarget of the link, or a replace of
  // the file, after the `lstat` of the old target; the last `realPath` sees a
  // move to another path of the same file.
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
  // Decoding drops a UTF-8 byte order mark, as omp's reader does; the change
  // check compares the raw bytes, so an added or removed mark still counts.
  const toggle = yield* toggleOpenAiTier(new TextDecoder().decode(bytes), onTier);
  // Refuse a changed identity before reading again, read, then check the
  // identity once more, so a replace or a retarget during that read counts.
  // A failed second read checks the identity too: a file that became a
  // folder is a change, not a read error.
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
  yield* Effect.try({
    try: () => replaceFile(identity.target, toggle.text, { mode: 0o600 }),
    catch: (cause) => new ConfigWriteError({ message: errorMessage(cause) }),
  });
  return toggle;
});
