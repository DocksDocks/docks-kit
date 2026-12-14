import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getBundledModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog";

const SOT = resolve(import.meta.dirname, "../../SoT/.omp");
const PACKAGES = resolve(import.meta.dirname, "node_modules/@oh-my-pi");
const ROLE_ALIAS = /^(?:\*(?::\S+)?|@[^\s/@,]+|pi\/[^\s/@,]+)$/;
const CANDIDATE = /^([^\s/@,]+)\/(.+?)(?::([a-z]+))?$/;
const LEVELS_WITHOUT_EFFORT = ["off", "auto", "inherit"];

const fields = (value: unknown): Readonly<Record<string, unknown>> => Object(value);

const packageVersion = (name: string): string =>
  String(fields(JSON.parse(readFileSync(resolve(PACKAGES, name, "package.json"), "utf8"))).version);

function selectors(config: Readonly<Record<string, unknown>>): Array<string> {
  const chains = Object.values(fields(fields(config.retry).fallbackChains)).flatMap((chain) =>
    Array.isArray(chain) ? chain : [chain],
  );
  return [...new Set([...Object.values(fields(config.modelRoles)), ...chains].map(String))]
    .map((selector) => selector.trim())
    .filter((selector) => !selector.startsWith("web/"));
}

function catalogDifferences(
  config: Readonly<Record<string, unknown>>,
  models: unknown,
  release: string,
): { readonly checked: number; readonly differences: ReadonlyArray<string> } {
  const differences: Array<string> = [];
  let checked = 0;
  for (const selector of selectors(config)) {
    for (const candidate of selector.split(",").map((part) => part.trim())) {
      if (ROLE_ALIAS.test(candidate)) continue;
      checked += 1;
      const match = CANDIDATE.exec(candidate);
      if (match === null) {
        differences.push(`${selector}: ${candidate} is neither a role alias nor <provider>/<id>`);
        continue;
      }
      const [, provider = "", id = "", level] = match;
      const row = getBundledModel(provider, id);
      if (row === undefined) {
        differences.push(
          `${selector}: ${provider}/${id} is no row of the bundled catalog of @oh-my-pi/pi-catalog ${release}`,
        );
        continue;
      }
      if (level === undefined || LEVELS_WITHOUT_EFFORT.includes(level)) continue;
      const override = fields(fields(fields(fields(models).providers)[provider]).modelOverrides)[
        id
      ];
      const overrideList = fields(fields(override).thinking).efforts;
      const efforts = Array.isArray(overrideList)
        ? overrideList.map(String)
        : getSupportedEfforts(row).map(String);
      if (!efforts.includes(level)) {
        differences.push(
          `${selector}: the efforts [${efforts.join(", ")}] of ${provider}/${id} in @oh-my-pi/pi-catalog ${release} lack ${level}`,
        );
      }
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
