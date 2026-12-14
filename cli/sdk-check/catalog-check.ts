import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getBundledModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog";
import { resolveConfiguredModelPatterns } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
  MAX_THINKING_SUFFIX_OPTIONS,
  splitThinkingSuffix,
} from "@oh-my-pi/pi-coding-agent/config/model-selector";

const SOT = resolve(import.meta.dirname, "../../SoT/.omp");
const PACKAGES = resolve(import.meta.dirname, "node_modules/@oh-my-pi");
const PROVIDER_SELECTOR = /^[^\s/@,*]+\/\S+$/;
const LEVELS_WITHOUT_EFFORT = ["off", "auto"];
const WEB_PREFIX = "web/";

const fields = (value: unknown): Readonly<Record<string, unknown>> => Object(value);

const packageVersion = (name: string): string =>
  String(fields(JSON.parse(readFileSync(resolve(PACKAGES, name, "package.json"), "utf8"))).version);

function selectors(config: Readonly<Record<string, unknown>>): Array<string> {
  const chains = Object.values(fields(fields(config.retry).fallbackChains)).flatMap((chain) =>
    Array.isArray(chain) ? chain : [chain],
  );
  return [...new Set([...Object.values(fields(config.modelRoles)), ...chains].map(String))]
    .map((selector) => selector.trim())
    .filter((selector) => !selector.startsWith(WEB_PREFIX));
}

function patternDifference(pattern: string, models: unknown, release: string): string | undefined {
  if (!PROVIDER_SELECTOR.test(pattern)) {
    return `${pattern} is no <provider>/<id> selector: a role alias with no role, or a form that this step cannot read`;
  }
  const slash = pattern.indexOf("/");
  const { level } = splitThinkingSuffix(pattern, slash, MAX_THINKING_SUFFIX_OPTIONS);
  let base = pattern;
  for (let split = splitThinkingSuffix(base, slash, MAX_THINKING_SUFFIX_OPTIONS); split.level;) {
    base = split.base;
    split = splitThinkingSuffix(base, slash, MAX_THINKING_SUFFIX_OPTIONS);
  }
  const provider = base.slice(0, slash);
  const id = base.slice(slash + 1);
  const row = getBundledModel(provider, id);
  if (row === undefined) {
    return `${provider}/${id} is no row of the bundled catalog of @oh-my-pi/pi-catalog ${release}`;
  }
  if (level === undefined || LEVELS_WITHOUT_EFFORT.includes(level)) return undefined;
  const override = fields(fields(fields(fields(models).providers)[provider]).modelOverrides)[id];
  const overrideList = fields(fields(override).thinking).efforts;
  const efforts = Array.isArray(overrideList)
    ? overrideList.map(String)
    : getSupportedEfforts(row).map(String);
  return efforts.includes(level)
    ? undefined
    : `the efforts [${efforts.join(", ")}] of ${provider}/${id} in @oh-my-pi/pi-catalog ${release} lack ${level}`;
}

function catalogDifferences(
  config: Readonly<Record<string, unknown>>,
  models: unknown,
  release: string,
): { readonly checked: number; readonly differences: ReadonlyArray<string> } {
  const roles = fields(config.modelRoles);
  const lookup = {
    getModelRole: (role: string): string | undefined =>
      typeof roles[role] === "string" ? roles[role] : undefined,
  };
  const differences: Array<string> = [];
  let checked = 0;
  for (const selector of selectors(config)) {
    const patterns = resolveConfiguredModelPatterns(selector, lookup).filter(
      (pattern) => !pattern.startsWith(WEB_PREFIX),
    );
    if (patterns.length === 0) {
      checked += 1;
      differences.push(`${selector}: resolves to no model selector (a cycle of role aliases)`);
    }
    for (const pattern of patterns) {
      checked += 1;
      const difference = patternDifference(pattern, models, release);
      if (difference !== undefined) differences.push(`${selector}: ${difference}`);
    }
  }
  return { checked, differences };
}

if (import.meta.main) {
  const release = packageVersion("pi-catalog");
  const sdk = packageVersion("pi-coding-agent");
  const versionDifferences =
    release === sdk
      ? []
      : [`@oh-my-pi/pi-catalog ${release} is not the release ${sdk} of @oh-my-pi/pi-coding-agent`];
  const { checked, differences } = catalogDifferences(
    fields(Bun.YAML.parse(readFileSync(resolve(SOT, "config.yml"), "utf8"))),
    Bun.YAML.parse(readFileSync(resolve(SOT, "models.yml"), "utf8")),
    release,
  );
  const all = [...versionDifferences, ...differences];
  for (const difference of all) console.log(difference);
  console.log(`catalog: ${checked} cases, ${all.length} differences`);
  if (all.length > 0) process.exit(1);
}
