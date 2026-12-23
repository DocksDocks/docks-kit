import { Result, Schema } from "effect";
import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Alias,
  type Document,
  type Node,
  type Pair,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

import { failureText } from "../runtime/errorText";
import { OMP_RETIRED_BASH_PATTERNS, OMP_RETIRED_VALUES, pruneOmpConfig } from "./ompRemovals";

export class OmpYamlInvalid extends Schema.TaggedError<
  OmpYamlInvalid,
  { readonly brand: unique symbol }
>()("OmpYamlInvalid", {
  message: Schema.String,
}) {}

const YAML_ANCHOR = /(?:^|[\s,[\]{}:])&[^\s,[\]{}]+/;
const YAML_ALIAS = /(?:^|[\s,[\]{}:])\*[^\s,[\]{}]+/;

function mayHaveAliases(sotText: string, deployedText?: string): boolean {
  const hasAnchor =
    YAML_ANCHOR.test(sotText) || (deployedText !== undefined && YAML_ANCHOR.test(deployedText));
  if (!hasAnchor) return false;
  return YAML_ALIAS.test(sotText) || (deployedText !== undefined && YAML_ALIAS.test(deployedText));
}

const RETIRED_PATHS: ReadonlyArray<ReadonlyArray<string>> = [
  ...new Set(OMP_RETIRED_VALUES.map((entry) => entry.path)),
].map((path) => path.split("."));

function aliasTargets(...roots: ReadonlyArray<Document | YAMLMap>) {
  const targets = new Map<Alias, Node | undefined>();
  for (const root of roots) {
    const lastAnchor = new Map<string, Node>();
    visit(root, {
      Node(_, node) {
        if (!isAlias(node) && node.anchor !== undefined) lastAnchor.set(node.anchor, node);
      },
      Alias(_, alias) {
        targets.set(alias, lastAnchor.get(alias.source));
      },
    });
  }
  return targets;
}

function yamlText(
  doc: Document,
  before?: ReadonlyMap<Alias, Node | undefined>,
): Result.Result<string, OmpYamlInvalid> {
  const text = Result.try({
    try: () => doc.toString(),
    catch: (cause) => new OmpYamlInvalid({ message: failureText(cause) }),
  });
  if (Result.isFailure(text) || before === undefined || before.size === 0) return text;
  for (const [alias, target] of aliasTargets(doc)) {
    if (before.get(alias) !== target) {
      return Result.fail(
        new OmpYamlInvalid({
          message: `Sync would change the target of YAML alias *${alias.source}. Give each anchor a unique name, then run docks-kit sync again`,
        }),
      );
    }
  }
  return text;
}

type DropDeployedKey = (path: ReadonlyArray<string>, key: string) => boolean;

type MergeSequence = (path: ReadonlyArray<string>, sotSeq: YAMLSeq, deployedSeq: YAMLSeq) => void;

const fallbackChainsPath = ["retry", "fallbackChains"] as const;

function stringKey(key: unknown): string | undefined {
  if (typeof key === "string") return key;
  if (isScalar(key) && typeof key.value === "string") return key.value;
  return undefined;
}

function keyName(key: unknown): string {
  return isScalar(key) ? String(key.value) : String(key);
}

const dropFallbackWildcard: DropDeployedKey = (path, key) =>
  path.length === fallbackChainsPath.length &&
  path[0] === fallbackChainsPath[0] &&
  path[1] === fallbackChainsPath[1] &&
  key.includes("/");

const keepEveryKey: DropDeployedKey = () => false;

const keepSotSequence: MergeSequence = () => {};

function bashPatternKey(approval: string, match: string): string {
  return `${approval.trim().toLowerCase()}\u0000${match.trim().replace(/\s+/gu, " ")}`;
}

const RETIRED_BASH_PATTERNS: ReadonlySet<string> = new Set(
  OMP_RETIRED_BASH_PATTERNS.filter((rule) => rule.approval === "deny").map((rule) => rule.match),
);

function isExactRetiredBashPattern(node: unknown): boolean {
  if (!isMap(node) || node.items.length !== 2) return false;
  let match: string | undefined;
  let approval: string | undefined;
  for (const pair of node.items) {
    const key = stringKey(pair.key);
    const value = isScalar(pair.value) ? pair.value.value : pair.value;
    if (key === "match" && typeof value === "string") match = value;
    else if (key === "approval" && typeof value === "string") approval = value;
    else return false;
  }
  return approval === "deny" && match !== undefined && RETIRED_BASH_PATTERNS.has(match);
}

function bashPatternInfo(
  node: unknown,
): { readonly key: string; readonly approval: string } | undefined {
  if (!isMap(node)) return undefined;
  const match = node.get("match");
  const approval = node.get("approval");
  if (typeof match !== "string" || typeof approval !== "string") return undefined;
  const normalizedApproval = approval.trim().toLowerCase();
  return {
    key: bashPatternKey(normalizedApproval, match),
    approval: normalizedApproval,
  };
}

const mergeBashPatterns: MergeSequence = (path, sotSeq, deployedSeq) => {
  if (path.length !== 2 || path[0] !== "bash" || path[1] !== "patterns") return;
  const kitKeys = new Set<string>();
  const kit: Record<"deny" | "prompt" | "allow", Array<unknown>> = {
    deny: [],
    prompt: [],
    allow: [],
  };
  const user: Record<"deny" | "prompt" | "other", Array<unknown>> = {
    deny: [],
    prompt: [],
    other: [],
  };
  for (const item of sotSeq.items) {
    const info = bashPatternInfo(item);
    if (info !== undefined) kitKeys.add(info.key);
    const approval = info?.approval;
    kit[approval === "deny" || approval === "prompt" ? approval : "allow"].push(item);
  }
  for (const item of deployedSeq.items) {
    if (isExactRetiredBashPattern(item)) continue;
    const info = bashPatternInfo(item);
    if (info !== undefined && kitKeys.has(info.key)) {
      continue;
    }
    const approval = info?.approval;
    user[approval === "deny" || approval === "prompt" ? approval : "other"].push(item);
  }
  sotSeq.items = [
    ...kit.deny,
    ...user.deny,
    ...user.prompt,
    ...kit.prompt,
    ...user.other,
    ...kit.allow,
  ];
};

function pruneMapping(mapping: YAMLMap, path: ReadonlyArray<string>, drop: DropDeployedKey): void {
  for (let index = mapping.items.length - 1; index >= 0; index--) {
    const pair = mapping.items[index];
    if (pair === undefined) continue;

    if (drop(path, keyName(pair.key))) {
      mapping.items.splice(index, 1);
      continue;
    }

    const key = stringKey(pair.key);
    if (key !== undefined && isMap(pair.value)) {
      pruneMapping(pair.value, [...path, key], drop);
    }
  }
}

function mergeMappings(
  sotMapping: YAMLMap,
  deployedMapping: YAMLMap,
  path: ReadonlyArray<string>,
  drop: DropDeployedKey,
  mergeSequence: MergeSequence,
): void {
  const deployedByKey = new Map<string, Pair>();
  for (const deployedPair of deployedMapping.items) {
    const key = stringKey(deployedPair.key);
    if (key !== undefined && !deployedByKey.has(key)) deployedByKey.set(key, deployedPair);
  }

  const managedKeys = new Set<string>();
  for (const sotPair of sotMapping.items) {
    const key = stringKey(sotPair.key);
    if (key === undefined) continue;
    managedKeys.add(key);

    const deployedPair = deployedByKey.get(key);
    if (deployedPair !== undefined && isMap(sotPair.value) && isMap(deployedPair.value)) {
      mergeMappings(sotPair.value, deployedPair.value, [...path, key], drop, mergeSequence);
    }
    if (deployedPair !== undefined && isSeq(sotPair.value) && isSeq(deployedPair.value)) {
      mergeSequence([...path, key], sotPair.value, deployedPair.value);
    }
  }

  for (const deployedPair of deployedMapping.items) {
    const key = stringKey(deployedPair.key);
    if (key !== undefined && managedKeys.has(key)) continue;

    if (drop(path, keyName(deployedPair.key))) continue;
    if (key !== undefined && isMap(deployedPair.value)) {
      pruneMapping(deployedPair.value, [...path, key], drop);
    }
    sotMapping.items.push(deployedPair);
  }
}

function parseDeployedDocument(text: string | undefined, name: string) {
  if (text === undefined) return Result.succeed(undefined);
  const doc = parseDocument(text);
  const error = doc.errors[0];
  if (error !== undefined) {
    return Result.fail(
      new OmpYamlInvalid({ message: `Invalid deployed omp ${name} YAML: ${error.message}` }),
    );
  }
  const root = doc.contents;
  if (root === null || root === undefined || (isScalar(root) && root.value === null)) {
    return Result.succeed(undefined);
  }
  if (!isMap(root)) {
    return Result.fail(
      new OmpYamlInvalid({ message: `Deployed omp ${name} YAML root must be a mapping` }),
    );
  }
  return Result.succeed({ doc, root });
}

function parseDeployedMapping(text: string | undefined, name: string) {
  return Result.map(parseDeployedDocument(text, name), (parsed) => parsed?.root);
}

function hasPath(root: YAMLMap, segments: ReadonlyArray<string>): boolean {
  let cursor: unknown = root;
  for (const segment of segments) {
    if (!isMap(cursor)) return false;
    let next: unknown;
    let found = false;
    for (const pair of cursor.items) {
      if (stringKey(pair.key) === segment) {
        next = pair.value;
        found = true;
        break;
      }
    }
    if (!found) return false;
    cursor = next;
  }
  return true;
}

function hasRetiredPath(root: YAMLMap): boolean {
  return RETIRED_PATHS.some((segments) => hasPath(root, segments));
}

function isPlainStringKey(key: unknown): boolean {
  if (typeof key === "string") return true;
  return isScalar(key) && typeof key.value === "string" && key.tag === undefined;
}

function allPlainUntagged(node: unknown): boolean {
  if (isMap(node)) {
    if (node.tag !== undefined) return false;
    for (const pair of node.items) {
      if (!isPlainStringKey(pair.key) || !allPlainUntagged(pair.value)) return false;
    }
    return true;
  }
  if (isSeq(node)) {
    if (node.tag !== undefined) return false;
    for (const item of node.items) {
      if (!allPlainUntagged(item)) return false;
    }
    return true;
  }
  if (isPair(node)) {
    return isPlainStringKey(node.key) && allPlainUntagged(node.value);
  }
  if (isScalar(node)) {
    return node.tag === undefined;
  }
  return true;
}

function parseMapping(text: string, label: string) {
  const doc = parseDocument(text);
  const error = doc.errors[0];
  if (error !== undefined) {
    return Result.fail(new OmpYamlInvalid({ message: `Invalid ${label} YAML: ${error.message}` }));
  }
  const root = doc.contents;
  if (!isMap(root)) {
    return Result.fail(new OmpYamlInvalid({ message: `${label} YAML root must be a mapping` }));
  }
  return Result.succeed({ doc, root });
}

function mergeMappingDocument(
  sotText: string,
  deployed: YAMLMap | undefined,
  name: string,
  drop: DropDeployedKey,
  mergeSequence: MergeSequence,
  checkAliases = false,
) {
  return Result.map(parseMapping(sotText, `SoT omp ${name}`), ({ doc, root }) => {
    const aliases =
      checkAliases && deployed !== undefined ? aliasTargets(root, deployed) : undefined;
    if (deployed !== undefined) mergeMappings(root, deployed, [], drop, mergeSequence);
    return { doc, root, aliases };
  });
}

function configDocument(sotText: string, deployedText: string | undefined) {
  return Result.gen(function* () {
    const deployed = yield* parseDeployedMapping(deployedText, "config.yml");
    const { doc, root, aliases } = yield* mergeMappingDocument(
      sotText,
      deployed,
      "config.yml",
      dropFallbackWildcard,
      mergeBashPatterns,
      mayHaveAliases(sotText, deployedText),
    );
    const rendered = yield* yamlText(doc, aliases);
    return {
      doc,
      root,
      hadMapping: deployed !== undefined,
      merged: deployed === undefined ? sotText : rendered,
    };
  });
}

export function mergeOmpConfig(sotText: string, deployedText: string) {
  return Result.map(configDocument(sotText, deployedText), ({ merged }) => merged);
}

export function prepareConfig(sotText: string, deployedText: string | undefined) {
  return Result.gen(function* () {
    const config = yield* configDocument(sotText, deployedText);
    const { merged, hadMapping } = config;
    const mergeChanged = merged !== deployedText;
    const retired = hasRetiredPath(config.root);
    if (!retired && allPlainUntagged(config.root)) {
      return { text: merged, mergeChanged, pruned: [], hadMapping };
    }
    const { doc, root } =
      hadMapping && mergeChanged ? yield* parseMapping(merged, "merged omp config.yml") : config;
    if (!retired) {
      return { text: merged, mergeChanged, pruned: [], hadMapping };
    }
    const aliases = mayHaveAliases(merged) ? aliasTargets(root) : undefined;
    const pruned = pruneOmpConfig(root);
    const text = pruned.length === 0 ? merged : yield* yamlText(doc, aliases);
    return { text, mergeChanged, pruned, hadMapping };
  });
}

export function mergeOmpModels(sotText: string, deployedText: string) {
  return Result.gen(function* () {
    if (deployedText === sotText) {
      const parsed = yield* parseDeployedDocument(deployedText, "models.yml");
      if (parsed === undefined) return sotText;
      if (allPlainUntagged(parsed.root)) return yield* yamlText(parsed.doc);
      const { doc, aliases } = yield* mergeMappingDocument(
        sotText,
        parsed.root,
        "models.yml",
        keepEveryKey,
        keepSotSequence,
        mayHaveAliases(sotText, deployedText),
      );
      return yield* yamlText(doc, aliases);
    }
    const deployed = yield* parseDeployedMapping(deployedText, "models.yml");
    if (deployed === undefined) return sotText;
    const { doc, aliases } = yield* mergeMappingDocument(
      sotText,
      deployed,
      "models.yml",
      keepEveryKey,
      keepSotSequence,
      mayHaveAliases(sotText, deployedText),
    );
    return yield* yamlText(doc, aliases);
  });
}
