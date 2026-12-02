/**
 * EngineNative sync retired-entry pruning. `ompYaml.ts mergeOmpConfig` and
 * `mergeOmpModels` are additive: their `mergeMappings, deployed-key retention
 * loop` returns every deployed key absent from the SoT to the merged result,
 * and `mergeBashPatterns` keeps a deployed rule the SoT stops shipping as a user
 * rule. Removing a key or rule from `SoT/.omp/config.yml` or
 * `SoT/.omp/models.yml` therefore never removes it from the deployed file. This
 * pass force-prunes an inventory of retired kit-owned keys and rules on every
 * sync, without `--reconcile`. Message strings and prune semantics are part of
 * the contract.
 */
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";

import { replaceFile } from "./atomicWrite";
import { bridgeSync } from "./bridge";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import { backupPrivateFile } from "./ompFileDeploy";
import { bashPatternKey, bashRuleKey, yamlText } from "./ompYaml";
import { mutationRegion } from "./signalGuard";

/** A retired leaf value: a scalar, or a sequence the kit shipped as one value. */
type RetiredValue = string | number | boolean | ReadonlyArray<string>;

/**
 * Keys the kit used to deploy, each paired with the exact value it deployed. A
 * key is pruned only while the deployed value still equals that value, so a
 * user who changed the setting keeps it. A key listed twice shipped both
 * values at different times.
 *
 * Most recorded values equal omp's current default, so pruning them changes no
 * behavior today and lets a later upstream default change take effect. These
 * entries differ from the default, and pruning them is intended:
 * - `retry.usageAwareFallback: true` restores omp's default `false`, which
 *   removes the coding-plan reserve prompt.
 * - `advisor.enabled: true` and `advisor.syncBacklog: "1"` (defaults `false`
 *   and `"off"`), `modelRoles.advisor`, and the empty
 *   `retry.fallbackChains.advisor` chain: the owner removed the advisor. omp
 *   keeps it off, and an `/advisor on` session runs on the `slow` role.
 * - `codexResets.autoRedeem: "no"`: omp migrates this legacy key in memory to
 *   `autoRedeem5h` and `autoRedeemWeekly`, which the SoT now declares with the
 *   same value.
 * - `compaction.thresholdTokens: 231200`: an old fixed compaction trigger.
 *   Pruning it restores omp's reserve-based default `-1`.
 * - The 18 entries from `task.maxConcurrency` to `github.enabled`: overrides
 *   that the owner returned to the omp 19.0.0 defaults. Pruning one restores
 *   the omp default, for example `task.maxEffort` `max` instead of `xhigh`.
 */
export const OMP_RETIRED_VALUES: ReadonlyArray<readonly [string, RetiredValue]> = [
  ["symbolPreset", "unicode"],
  ["theme.dark", "titanium"],
  ["statusLine.preset", "default"],
  ["statusLine.showHookStatus", true],
  ["statusLine.sessionAccent", true],
  ["statusLine.transparent", false],
  ["terminal.showProgress", false],
  ["tui.textSizing", false],
  ["tui.tight", false],
  ["display.shimmer", "classic"],
  ["omitThinking", false],
  ["hideThinkingBlock", false],
  ["autocompleteMaxVisible", 10],
  ["emojiAutocomplete", true],
  ["readLineNumbers", false],
  ["interruptMode", "immediate"],
  ["autoResume", false],
  ["startup.changelogMode", "summary"],
  ["retry.usageAwareFallback", true],
  ["defaultThinkingLevel", "high"],
  ["tier.anthropic", "none"],
  ["advisor.enabled", true],
  ["advisor.enabled", false],
  ["advisor.syncBacklog", "1"],
  ["task.softRequestBudget", 200],
  ["task.softRequestBudgetNotice", true],
  ["task.batch", true],
  ["task.enableEffort", false],
  ["task.maxRecursionDepth", 2],
  ["modelRoles.advisor", "anthropic/claude-opus-5-5:medium"],
  ["providers.anthropic.serverSideFallback", false],
  ["providers.fetch", "auto"],
  ["retry.fallbackChains.advisor", []],
  ["includeWorkspaceTree", false],
  ["commands.enableOpencodeUser", false],
  ["skills.enableClaudeUser", false],
  ["skills.enableCodexUser", false],
  ["skills.enableAgentsUser", true],
  ["compaction.thresholdTokens", -1],
  ["compaction.thresholdTokens", 231200],
  ["textVerbosity", "low"],
  ["codexResets.autoRedeem", "no"],
  ["tools.approvalMode", "yolo"],
  ["task.maxConcurrency", 16],
  ["task.maxEffort", "xhigh"],
  ["task.maxRuntimeMs", 3600000],
  ["task.agentIdleTtlMs", 120000],
  ["task.enableLsp", true],
  ["task.eager", "always"],
  ["task.showResolvedModelBadge", true],
  ["find.enabled", true],
  ["providers.webSearchTimeoutSeconds", 30],
  ["browser.idleCloseSec", 600],
  ["steeringMode", "all"],
  ["doubleEscapeAction", "tree"],
  ["features.unexpectedStopDetection", "smart"],
  ["compaction.idleEnabled", true],
  ["compaction.handoffSaveToDisk", true],
  ["commands.enableOpencodeProject", false],
  ["statusLine.compactThinkingLevel", false],
  ["github.enabled", true],
];

/**
 * Keys retired outright and pruned at any value, because the key itself no
 * longer means anything. omp migrates `providers.webSearchOrder` in memory into
 * `modelRoles.web` plus `retry.fallbackChains.web` and then drops it, but never
 * writes that expansion back to the file.
 */
const OMP_RETIRED_KEYS: ReadonlyArray<string> = ["providers.webSearchOrder"];

/**
 * models.yml blocks the kit used to deploy, each with the exact value it
 * deployed. A block is pruned only while the deployed block still equals that
 * value, so a user edit survives.
 *
 * `claude-opus-5-5` carried limits, ladder, and prices while the shared catalog
 * served the id as an empty stub. The catalog now publishes the same limits,
 * prices, and ladder. The block's `defaultLevel: high` applied only to a bare
 * selector, and every kit selector names its level.
 *
 * `gpt-6-astra` carried the kit's worked ladder override while the `astra`
 * role ran GPT-6 Astra. The role moved to GPT-6.2 Astra, and the override
 * moved with it to the `gpt-6.2-astra` key, so no role uses this block.
 */
const OMP_RETIRED_MODEL_BLOCKS: ReadonlyArray<readonly [string, unknown]> = [
  [
    "providers.anthropic.modelOverrides.claude-opus-5-5",
    {
      name: "Claude Opus 5.5",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1000000,
      maxTokens: 128000,
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      thinking: {
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultLevel: "high",
      },
    },
  ],
  [
    "providers.openai-codex.modelOverrides.gpt-6-astra",
    {
      thinking: {
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultLevel: "xhigh",
      },
    },
  ],
];

/** Each two-letter short-option cluster with a first letter from `first` and a second from `second`. */
function shortClusters(first: string, second: string): Array<string> {
  return [...first].flatMap((a) => [...second].map((b) => `-${a}${b}`));
}

/** The rule pair that matches `option` as the first word after `command`, or after any later word. */
function optionRules(command: string, options: ReadonlyArray<string>): Array<string> {
  return options.flatMap((option) => [`${command} ${option}*`, `${command} * ${option}*`]);
}

/**
 * The 492 prompt rules the kit shipped through 0.22.7: history-destroying git,
 * each `git push` spelling that could force, and each git command that skips
 * the repository's hooks. The letter sets are the no-argument short options of
 * `git push`, `git commit`, and `git am`; a cluster that starts with `-n` (or
 * `-f` for `git push`) was covered by the single-option rule.
 */
const RETIRED_PROMPT_MATCHES: ReadonlyArray<string> = [
  "git clean",
  "git clean *",
  "git reset *--hard*",
  ...optionRules("git push", ["-f", ...shortClusters("vqdnu46", "vqdnu46f"), "--f", "--mi", "+"]),
  "*git * --no-v*",
  ...optionRules("*git commit", ["-n", ...shortClusters("qvseaipoz", "qvseaipnoz")]),
  ...optionRules("*git am", ["-n", ...shortClusters("i3qsukmcr", "in3qsukmcr")]),
  "*git *core.hooksPath*",
  "*git *core.hookspath*",
  "*GIT_CONFIG_PARAMETERS*",
  "*GIT_CONFIG_COUNT*",
];

/**
 * `bash.patterns` rules the kit used to deploy, each with the exact match and
 * approval it deployed. A deployed rule is pruned only while it equals one of
 * these under the merge's rule normalization, so a user rule with another match
 * or approval survives.
 *
 * The kit prompted before every file removal: rm and its wrappers, find
 * -delete, git rm, git worktree remove, and gio trash. The three `-- *` allows
 * existed only to skip those prompts.
 *
 * The kit also prompted before a `git push` word that starts with `$` or a
 * backtick. It now denies a `$` or a backtick anywhere after `git push`, so
 * the old prompt copies would otherwise stay behind as user prompts.
 *
 * Since 0.22.8 the kit ships no prompt rule at all, because a subagent rejects
 * every prompt; `RETIRED_PROMPT_MATCHES` lists the rest.
 */
const OMP_RETIRED_BASH_RULES: ReadonlyArray<{
  readonly match: string;
  readonly approval: "allow" | "prompt";
}> = [
  { match: "git rm -- *", approval: "allow" },
  { match: "git worktree remove -- *", approval: "allow" },
  { match: "gio trash -- *", approval: "allow" },
  { match: "rm", approval: "prompt" },
  { match: "rm *", approval: "prompt" },
  { match: "*/rm", approval: "prompt" },
  { match: "*/rm *", approval: "prompt" },
  { match: "xargs rm", approval: "prompt" },
  { match: "xargs rm *", approval: "prompt" },
  { match: "xargs * rm", approval: "prompt" },
  { match: "xargs * rm *", approval: "prompt" },
  { match: "env * rm", approval: "prompt" },
  { match: "env * rm *", approval: "prompt" },
  { match: "command rm", approval: "prompt" },
  { match: "command rm *", approval: "prompt" },
  { match: "exec rm", approval: "prompt" },
  { match: "exec rm *", approval: "prompt" },
  { match: "nohup rm", approval: "prompt" },
  { match: "nohup rm *", approval: "prompt" },
  { match: "nice rm", approval: "prompt" },
  { match: "nice rm *", approval: "prompt" },
  { match: "nice * rm", approval: "prompt" },
  { match: "nice * rm *", approval: "prompt" },
  { match: "time rm", approval: "prompt" },
  { match: "time rm *", approval: "prompt" },
  { match: "timeout * rm", approval: "prompt" },
  { match: "timeout * rm *", approval: "prompt" },
  { match: "stdbuf * rm", approval: "prompt" },
  { match: "stdbuf * rm *", approval: "prompt" },
  { match: "find -delete*", approval: "prompt" },
  { match: "find * -delete*", approval: "prompt" },
  { match: "find -exec*rm *", approval: "prompt" },
  { match: "find * -exec*rm *", approval: "prompt" },
  { match: "git rm", approval: "prompt" },
  { match: "git rm *", approval: "prompt" },
  { match: "git worktree remove", approval: "prompt" },
  { match: "git worktree remove *", approval: "prompt" },
  { match: "gio trash", approval: "prompt" },
  { match: "gio trash *", approval: "prompt" },
  { match: "git push $*", approval: "prompt" },
  { match: "git push * $*", approval: "prompt" },
  { match: "git push `*", approval: "prompt" },
  { match: "git push * `*", approval: "prompt" },
  ...RETIRED_PROMPT_MATCHES.map((match) => ({ match, approval: "prompt" as const })),
];

/** Normalized rule key to the name a prune message reports. */
const OMP_RETIRED_BASH_KEYS: ReadonlyMap<string, string> = new Map(
  OMP_RETIRED_BASH_RULES.map(({ match, approval }) => [
    bashRuleKey(match, approval),
    `bash.patterns "${match}" (${approval})`,
  ]),
);

type RetiredEntry = readonly [string, (node: unknown) => boolean];

/** Removes retired content from a deployed root mapping and names each removal. */
type Pruner = (root: YAMLMap) => Array<string>;

function indexOfKey(mapping: YAMLMap, key: string): number {
  return mapping.items.findIndex((pair) => {
    const name: unknown = pair.key;
    if (typeof name === "string") return name === key;
    return isScalar(name) && name.value === key;
  });
}

/**
 * Deletes `segments` when `matches` accepts the leaf value, then removes every
 * ancestor mapping the deletion left empty. An ancestor holding another key
 * survives, so `task` keeps its reviewer overrides while `tui` disappears once
 * both of its keys are gone.
 */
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

  // `commentBefore` can hold several blocks separated by a blank line. Only the
  // final block sits against this key; anything above it is a file or section
  // header that happens to precede the key, so it survives the removal instead
  // of leaving with it.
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
      // The key was last in its mapping, so there is no later key to carry the
      // header. A trailing mapping comment keeps the text in the file.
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

/** Pruner that deletes each matching retired key path. */
function retiredKeys(entries: ReadonlyArray<RetiredEntry>): Pruner {
  return (root) => {
    const pruned: Array<string> = [];
    for (const [path, matches] of entries) {
      if (deletePath(root, path.split("."), matches)) pruned.push(path);
    }
    return pruned;
  };
}

/** Deletes each retired kit rule from the deployed `bash.patterns` sequence. */
const retiredBashRules: Pruner = (root) => {
  const bash: unknown = root.get("bash");
  const patterns: unknown = isMap(bash) ? bash.get("patterns") : undefined;
  if (!isSeq(patterns)) return [];
  const pruned: Array<string> = [];
  patterns.items = patterns.items.filter((item) => {
    const key = bashPatternKey(item);
    const name = key === undefined ? undefined : OMP_RETIRED_BASH_KEYS.get(key);
    if (name === undefined) return true;
    pruned.push(name);
    return false;
  });
  return pruned;
};

/**
 * Applies each pruner to one deployed omp YAML file and succeeds with the
 * number of pruned entries. `alreadyBackedUp` is true when the merge of this
 * sync already wrote `<file>.bak`; a second backup would replace those
 * pre-sync bytes with the merged bytes. A pruned document that the YAML
 * library cannot write fails with `OmpYamlInvalid`.
 */
const pruneRetired = Effect.fnUntraced(function* (
  ctx: Ctx,
  file: string,
  label: string,
  pruners: ReadonlyArray<Pruner>,
  alreadyBackedUp: boolean,
) {
  const { change, echo, verbose, warn } = ctx.services.logger;
  if (!(yield* pathExists(file))) return 0;

  const doc = parseDocument(yield* readTextKeepingBom(file));
  const parseError = doc.errors[0];
  if (parseError !== undefined) {
    yield* bridgeSync("logger", () =>
      warn(`omp ${label} unreadable, retired entries not pruned: ${parseError.message}`),
    );
    return 0;
  }
  const contents = doc.contents;
  if (!isMap(contents)) return 0;

  const pruned = pruners.flatMap((prune) => prune(contents));

  if (pruned.length === 0) {
    yield* bridgeSync("logger", () => verbose(`omp ${label} carries no retired entries`));
    return 0;
  }
  if (ctx.dryRun) {
    yield* bridgeSync("logger", () => echo(`[dry-run] prune ${file}: ${pruned.join(", ")}`));
    return pruned.length;
  }
  if (!alreadyBackedUp) yield* backupPrivateFile(file);
  const text = yield* Effect.fromResult(yamlText(doc));
  // replaceFile writes through a symlinked file, so the link stays.
  yield* mutationRegion(bridgeSync("replaceFile", () => replaceFile(file, text, { mode: 0o600 })));
  const backupNote = alreadyBackedUp ? "" : ` (backup at ${label}.bak)`;
  yield* bridgeSync("logger", () =>
    change(
      `omp ${label} pruned ${pruned.length} retired entr(ies): ${pruned.join(", ")}${backupNote}`,
    ),
  );
  return pruned.length;
});

/** Prunes retired kit-owned keys and bash rules from a deployed omp config.yml; succeeds with the count. */
export function syncOmpRemovals(ctx: Ctx, configFile: string, alreadyBackedUp: boolean) {
  return pruneRetired(
    ctx,
    configFile,
    "config.yml",
    [
      retiredKeys([
        ...OMP_RETIRED_VALUES.map(([path, value]): RetiredEntry => [
          path,
          Array.isArray(value)
            ? (node) => isSeq(node) && isDeepStrictEqual(node.toJSON(), value)
            : (node) => isScalar(node) && node.value === value,
        ]),
        ...OMP_RETIRED_KEYS.map((path): RetiredEntry => [path, () => true]),
      ]),
      retiredBashRules,
    ],
    alreadyBackedUp,
  );
}

/** Prunes retired kit-owned blocks from a deployed omp models.yml; succeeds with the count. */
export function syncOmpModelRemovals(ctx: Ctx, modelsFile: string, alreadyBackedUp: boolean) {
  return pruneRetired(
    ctx,
    modelsFile,
    "models.yml",
    [
      retiredKeys(
        OMP_RETIRED_MODEL_BLOCKS.map(([path, block]): RetiredEntry => [
          path,
          (node) => isMap(node) && isDeepStrictEqual(node.toJSON(), block),
        ]),
      ),
    ],
    alreadyBackedUp,
  );
}
