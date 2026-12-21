import { Result, Schema } from "effect";
import {
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Alias,
  type Document,
  type Node,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

import { failureText } from "./errorText";
import { pruneOmpConfig } from "./ompRemovals";

export class OmpYamlInvalid extends Schema.TaggedError<
  OmpYamlInvalid,
  { readonly brand: unique symbol }
>()("OmpYamlInvalid", {
  message: Schema.String,
}) {}

function aliasTargets(...roots: ReadonlyArray<Document | YAMLMap>) {
  const targets = new Map<Alias, Node | undefined>();
  for (const root of roots) {
    const lastAnchor = new Map<string, Node>();
    visit(root, {
      Value(_, node) {
        if (node.anchor !== undefined) lastAnchor.set(node.anchor, node);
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

function bashRuleKey(match: string, approval: string): string {
  return `${approval.trim().toLowerCase()}\u0000${match.trim().replace(/\s+/gu, " ")}`;
}

function bashPatternKey(node: unknown): string | undefined {
  if (!isMap(node)) return undefined;
  const match = node.get("match");
  const approval = node.get("approval");
  if (typeof match !== "string" || typeof approval !== "string") return undefined;
  return bashRuleKey(match, approval);
}

const mergeBashPatterns: MergeSequence = (path, sotSeq, deployedSeq) => {
  if (path.length !== 2 || path[0] !== "bash" || path[1] !== "patterns") return;
  const kitKeys = new Set(sotSeq.items.map(bashPatternKey));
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
    const approval = bashPatternKey(item)?.split("\u0000")[0];
    kit[approval === "deny" || approval === "prompt" ? approval : "allow"].push(item);
  }
  for (const item of deployedSeq.items) {
    const key = bashPatternKey(item);
    if (key !== undefined && kitKeys.has(key)) continue;
    const approval = key?.split("\u0000")[0];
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
  for (const sotPair of sotMapping.items) {
    const key = stringKey(sotPair.key);
    if (key === undefined) continue;

    const deployedPair = deployedMapping.items.find(
      (candidate) => stringKey(candidate.key) === key,
    );
    if (deployedPair !== undefined && isMap(sotPair.value) && isMap(deployedPair.value)) {
      mergeMappings(sotPair.value, deployedPair.value, [...path, key], drop, mergeSequence);
    }
    if (deployedPair !== undefined && isSeq(sotPair.value) && isSeq(deployedPair.value)) {
      mergeSequence([...path, key], sotPair.value, deployedPair.value);
    }
  }

  for (const deployedPair of deployedMapping.items) {
    const key = stringKey(deployedPair.key);
    const isManaged =
      key !== undefined && sotMapping.items.some((candidate) => stringKey(candidate.key) === key);
    if (isManaged) continue;

    if (drop(path, keyName(deployedPair.key))) continue;
    if (key !== undefined && isMap(deployedPair.value)) {
      pruneMapping(deployedPair.value, [...path, key], drop);
    }
    sotMapping.items.push(deployedPair);
  }
}

function parseDeployedMapping(text: string | undefined, name: string) {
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
  return Result.succeed(root);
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
      sotText.includes("&") || deployedText?.includes("&"),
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
    const { doc, root } =
      hadMapping && mergeChanged ? yield* parseMapping(merged, "merged omp config.yml") : config;
    const aliases = merged.includes("&") ? aliasTargets(root) : undefined;
    const pruned = pruneOmpConfig(root);
    const text = pruned.length === 0 ? merged : yield* yamlText(doc, aliases);
    return { text, mergeChanged, pruned, hadMapping };
  });
}

export function mergeOmpModels(sotText: string, deployedText: string) {
  return Result.gen(function* () {
    const deployed = yield* parseDeployedMapping(deployedText, "models.yml");
    if (deployed === undefined) return sotText;
    const { doc } = yield* mergeMappingDocument(
      sotText,
      deployed,
      "models.yml",
      keepEveryKey,
      keepSotSequence,
    );
    return yield* yamlText(doc);
  });
}
