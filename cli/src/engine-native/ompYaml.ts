import { Result, Schema } from "effect";
import {
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type Document,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

import { failureText } from "./errorText";

export class OmpYamlInvalid extends Schema.TaggedError<
  OmpYamlInvalid,
  { readonly brand: unique symbol }
>()("OmpYamlInvalid", {
  message: Schema.String,
}) {}

export function yamlText(doc: Document): Result.Result<string, OmpYamlInvalid> {
  return Result.try({
    try: () => doc.toString(),
    catch: (cause) => new OmpYamlInvalid({ message: failureText(cause) }),
  });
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

export function bashRuleKey(match: string, approval: string): string {
  return `${approval.trim().toLowerCase()}\u0000${match.trim().replace(/\s+/gu, " ")}`;
}

export function bashPatternKey(node: unknown): string | undefined {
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

function mergeYamlDocuments(
  sotText: string,
  deployedText: string,
  name: string,
  drop: DropDeployedKey,
  mergeSequence: MergeSequence,
): Result.Result<string, OmpYamlInvalid> {
  const invalid = (message: string) => Result.fail(new OmpYamlInvalid({ message }));
  const deployedDoc = parseDocument(deployedText);
  const deployedError = deployedDoc.errors[0];
  if (deployedError !== undefined) {
    return invalid(`Invalid deployed omp ${name} YAML: ${deployedError.message}`);
  }

  const deployedContents = deployedDoc.contents;
  if (
    deployedContents === null ||
    deployedContents === undefined ||
    (isScalar(deployedContents) && deployedContents.value === null)
  ) {
    return Result.succeed(sotText);
  }
  if (!isMap(deployedContents)) {
    return invalid(`Deployed omp ${name} YAML root must be a mapping`);
  }

  const sotDoc = parseDocument(sotText);
  const sotError = sotDoc.errors[0];
  if (sotError !== undefined) {
    return invalid(`Invalid SoT omp ${name} YAML: ${sotError.message}`);
  }
  if (!isMap(sotDoc.contents)) {
    return invalid(`SoT omp ${name} YAML root must be a mapping`);
  }

  mergeMappings(sotDoc.contents, deployedContents, [], drop, mergeSequence);
  return yamlText(sotDoc);
}

export function mergeOmpConfig(
  sotText: string,
  deployedText: string,
): Result.Result<string, OmpYamlInvalid> {
  return mergeYamlDocuments(
    sotText,
    deployedText,
    "config.yml",
    dropFallbackWildcard,
    mergeBashPatterns,
  );
}

export function mergeOmpModels(
  sotText: string,
  deployedText: string,
): Result.Result<string, OmpYamlInvalid> {
  return mergeYamlDocuments(sotText, deployedText, "models.yml", keepEveryKey, keepSotSequence);
}
