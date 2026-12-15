import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";

import { replaceFile } from "./atomicWrite";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import { backupPrivateFile } from "./ompFileDeploy";
import { yamlText } from "./ompYaml";

export const RETIREMENT_MINORS = 5;

type RetiredValue = string | boolean | ReadonlyArray<string>;

interface ShippedRole {
  readonly path: string;
  readonly models: ReadonlyArray<string>;
}

export interface OmpRetiredValue {
  readonly path: string;
  readonly value: RetiredValue;
  readonly retiredIn: string;
  readonly whileRole?: ShippedRole;
}

const SWITCH_FABLE_ROLE: ShippedRole = {
  path: "modelRoles.switch_fable",
  models: [
    "anthropic/claude-fable-5:high",
    "anthropic/claude-fable-5-1:medium",
    "anthropic/claude-fable-5-2:medium",
  ],
};

export const OMP_RETIRED_VALUES: ReadonlyArray<OmpRetiredValue> = [
  ...SWITCH_FABLE_ROLE.models.map((value) => ({
    path: SWITCH_FABLE_ROLE.path,
    value,
    retiredIn: "0.40.0",
  })),
  {
    path: "modelTags.switch_fable.name",
    value: "Fable switch default",
    retiredIn: "0.40.0",
    whileRole: SWITCH_FABLE_ROLE,
  },
  {
    path: "modelTags.switch_fable.hidden",
    value: true,
    retiredIn: "0.40.0",
    whileRole: SWITCH_FABLE_ROLE,
  },
  {
    path: "retry.fallbackChains.switch_fable",
    value: [],
    retiredIn: "0.40.0",
    whileRole: SWITCH_FABLE_ROLE,
  },
  { path: "display.showTokenUsage", value: true, retiredIn: "0.41.0" },
];

function indexOfKey(mapping: YAMLMap, key: string): number {
  return mapping.items.findIndex((pair) => {
    const name: unknown = pair.key;
    if (typeof name === "string") return name === key;
    return isScalar(name) && name.value === key;
  });
}

function deletePath(
  root: YAMLMap,
  segments: ReadonlyArray<string>,
  matches: (value: unknown) => boolean,
): boolean {
  const owners: Array<YAMLMap> = [root];
  let cursor: YAMLMap = root;
  for (const segment of segments.slice(0, -1)) {
    const index = indexOfKey(cursor, segment);
    const pair = index < 0 ? undefined : cursor.items[index];
    if (pair === undefined || !isMap(pair.value)) return false;
    cursor = pair.value;
    owners.push(cursor);
  }

  const leaf = segments[segments.length - 1];
  if (leaf === undefined) return false;
  const leafIndex = indexOfKey(cursor, leaf);
  if (leafIndex < 0) return false;
  const leafPair = cursor.items[leafIndex];
  if (leafPair === undefined || !matches(leafPair.value)) return false;

  const leafKey: unknown = leafPair.key;
  const priorComment =
    isScalar(leafKey) && typeof leafKey.commentBefore === "string"
      ? leafKey.commentBefore.slice(0, Math.max(0, leafKey.commentBefore.lastIndexOf("\n\n")))
      : "";
  cursor.items.splice(leafIndex, 1);
  if (priorComment !== "") {
    const heir: unknown = cursor.items[leafIndex]?.key;
    if (isScalar(heir)) {
      heir.commentBefore =
        typeof heir.commentBefore === "string"
          ? `${priorComment}\n\n${heir.commentBefore}`
          : priorComment;
    } else {
      cursor.comment =
        typeof cursor.comment === "string" ? `${cursor.comment}\n${priorComment}` : priorComment;
    }
  }

  for (let depth = owners.length - 1; depth >= 1; depth--) {
    const mapping = owners[depth];
    if (mapping === undefined || mapping.items.length > 0) break;
    const owner = owners[depth - 1];
    const segment = segments[depth - 1];
    if (owner === undefined || segment === undefined) break;
    const index = indexOfKey(owner, segment);
    if (index >= 0) owner.items.splice(index, 1);
  }
  return true;
}

function holdsRetiredValue(node: unknown, value: RetiredValue): boolean {
  return Array.isArray(value)
    ? isSeq(node) && isDeepStrictEqual(node.toJSON(), value)
    : isScalar(node) && node.value === value;
}

function roleChosenByUser(root: YAMLMap, role: ShippedRole): boolean {
  let node: unknown = root;
  for (const segment of role.path.split(".")) {
    if (!isMap(node)) return false;
    const index = indexOfKey(node, segment);
    if (index < 0) return false;
    node = node.items[index]?.value;
  }
  return !role.models.some((model) => holdsRetiredValue(node, model));
}

export const syncOmpRemovals = Effect.fnUntraced(function* (
  ctx: Ctx,
  configFile: string,
  alreadyBackedUp: boolean,
) {
  const { change, echo, verbose, warn } = ctx.services.logger;
  if (!(yield* pathExists(configFile))) return 0;

  const doc = parseDocument(yield* readTextKeepingBom(configFile));
  const parseError = doc.errors[0];
  if (parseError !== undefined) {
    yield* warn(`omp config.yml unreadable, retired entries not pruned: ${parseError.message}`);
    return 0;
  }
  const contents = doc.contents;
  if (!isMap(contents)) return 0;

  const prunable = OMP_RETIRED_VALUES.filter(
    (entry) => entry.whileRole === undefined || !roleChosenByUser(contents, entry.whileRole),
  );
  const pruned: Array<string> = [];
  for (const entry of prunable) {
    if (
      deletePath(contents, entry.path.split("."), (node) => holdsRetiredValue(node, entry.value))
    ) {
      pruned.push(entry.path);
    }
  }

  if (pruned.length === 0) {
    yield* verbose("omp config.yml carries no retired entries");
    return 0;
  }
  if (ctx.dryRun) {
    yield* echo(`[dry-run] prune ${configFile}: ${pruned.join(", ")}`);
    return pruned.length;
  }
  if (!alreadyBackedUp) yield* backupPrivateFile(configFile);
  const text = yield* Effect.fromResult(yamlText(doc));

  yield* replaceFile(configFile, text, { mode: 0o600 });
  const backupNote = alreadyBackedUp ? "" : " (backup at config.yml.bak)";
  yield* change(
    `omp config.yml pruned ${pruned.length} retired entr(ies): ${pruned.join(", ")}${backupNote}`,
  );
  return pruned.length;
});
