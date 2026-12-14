import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";

import { replaceFile } from "./atomicWrite";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import { backupPrivateFile } from "./ompFileDeploy";
import { bashPatternKey, bashRuleKey, yamlText } from "./ompYaml";

type RetiredValue = string | number | boolean | ReadonlyArray<string>;

interface RetiredUnlessChosen {
  readonly path: string;
  readonly shipped: ReadonlyArray<RetiredValue>;
}

const SWITCH_FABLE_ROLE: RetiredUnlessChosen = {
  path: "modelRoles.switch_fable",
  shipped: [
    "anthropic/claude-fable-5:high",
    "anthropic/claude-fable-5-1:medium",
    "anthropic/claude-fable-5-2:medium",
  ],
};

export const OMP_RETIRED_VALUES: ReadonlyArray<
  readonly [string, RetiredValue] | readonly [string, RetiredValue, RetiredUnlessChosen]
> = [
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
  ["modelRoles.advisor", "anthropic/claude-opus-5-5:medium"],
  ...SWITCH_FABLE_ROLE.shipped.map((value) => [SWITCH_FABLE_ROLE.path, value] as const),
  ["modelTags.switch_fable.name", "Fable switch default", SWITCH_FABLE_ROLE],
  ["modelTags.switch_fable.hidden", true, SWITCH_FABLE_ROLE],
  ["providers.anthropic.serverSideFallback", false],
  ["providers.fetch", "auto"],
  ["retry.fallbackChains.advisor", []],
  ["retry.fallbackChains.switch_fable", [], SWITCH_FABLE_ROLE],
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

export const OMP_RETIRED_KEYS: ReadonlyArray<string> = ["providers.webSearchOrder"];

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

function shortClusters(first: string, second: string): Array<string> {
  return [...first].flatMap((a) => [...second].map((b) => `-${a}${b}`));
}

function optionRules(command: string, options: ReadonlyArray<string>): Array<string> {
  return options.flatMap((option) => [`${command} ${option}*`, `${command} * ${option}*`]);
}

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

const OMP_RETIRED_BASH_KEYS: ReadonlyMap<string, string> = new Map(
  OMP_RETIRED_BASH_RULES.map(({ match, approval }) => [
    bashRuleKey(match, approval),
    `bash.patterns "${match}" (${approval})`,
  ]),
);

type RetiredEntry = readonly [string, (node: unknown, root: YAMLMap) => boolean];

type Pruner = (root: YAMLMap) => Array<string>;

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

function userKeptChoice(root: YAMLMap, unless: RetiredUnlessChosen): boolean {
  let node: unknown = root;
  for (const segment of unless.path.split(".")) {
    if (!isMap(node)) return false;
    const index = indexOfKey(node, segment);
    if (index < 0) return false;
    node = node.items[index]?.value;
  }
  return !unless.shipped.some((value) => holdsRetiredValue(node, value));
}

function retiredKeys(entries: ReadonlyArray<RetiredEntry>): Pruner {
  return (root) => {
    const pruned: Array<string> = [];
    for (const [path, matches] of entries) {
      if (deletePath(root, path.split("."), (node) => matches(node, root))) pruned.push(path);
    }
    return pruned;
  };
}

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
    yield* warn(`omp ${label} unreadable, retired entries not pruned: ${parseError.message}`);
    return 0;
  }
  const contents = doc.contents;
  if (!isMap(contents)) return 0;

  const pruned = pruners.flatMap((prune) => prune(contents));

  if (pruned.length === 0) {
    yield* verbose(`omp ${label} carries no retired entries`);
    return 0;
  }
  if (ctx.dryRun) {
    yield* echo(`[dry-run] prune ${file}: ${pruned.join(", ")}`);
    return pruned.length;
  }
  if (!alreadyBackedUp) yield* backupPrivateFile(file);
  const text = yield* Effect.fromResult(yamlText(doc));

  yield* replaceFile(file, text, { mode: 0o600 });
  const backupNote = alreadyBackedUp ? "" : ` (backup at ${label}.bak)`;
  yield* change(
    `omp ${label} pruned ${pruned.length} retired entr(ies): ${pruned.join(", ")}${backupNote}`,
  );
  return pruned.length;
});

export function syncOmpRemovals(ctx: Ctx, configFile: string, alreadyBackedUp: boolean) {
  return pruneRetired(
    ctx,
    configFile,
    "config.yml",
    [
      retiredKeys([
        ...OMP_RETIRED_VALUES.map(([path, value, unless]): RetiredEntry => [
          path,
          (node, root) =>
            holdsRetiredValue(node, value) &&
            (unless === undefined || !userKeptChoice(root, unless)),
        ]),
        ...OMP_RETIRED_KEYS.map((path): RetiredEntry => [path, () => true]),
      ]),
      retiredBashRules,
    ],
    alreadyBackedUp,
  );
}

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
