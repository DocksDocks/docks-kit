import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const BUN_PIN_START = "# BEGIN GENERATED BUN PIN";
const BUN_PIN_END = "# END GENERATED BUN PIN";
const BUN_FLOOR_START = "# BEGIN GENERATED BUN FLOOR";
const BUN_FLOOR_END = "# END GENERATED BUN FLOOR";

interface BunVersions {
  readonly verified: string;
  readonly floor: string;
}

interface GeneratedBlock {
  readonly start: string;
  readonly end: string;
  readonly version: keyof BunVersions;
  readonly renderAssignment: (version: string) => string;
}

interface GeneratedScript {
  readonly path: string;
  readonly blocks: ReadonlyArray<GeneratedBlock>;
}

const renderBashBunPin = (version: string): string => `BUN_PIN=${JSON.stringify(version)}`;
const renderPowerShellBunPin = (version: string): string => `$BunPin = ${JSON.stringify(version)}`;
const renderBashBunFloor = (version: string): string => `BUN_FLOOR=${JSON.stringify(version)}`;
const renderPowerShellBunFloor = (version: string): string =>
  `$BunFloor = ${JSON.stringify(version)}`;

const bashBunPin = {
  start: BUN_PIN_START,
  end: BUN_PIN_END,
  version: "verified",
  renderAssignment: renderBashBunPin,
} as const;
const powerShellBunPin = {
  start: BUN_PIN_START,
  end: BUN_PIN_END,
  version: "verified",
  renderAssignment: renderPowerShellBunPin,
} as const;
const bashBunFloor = {
  start: BUN_FLOOR_START,
  end: BUN_FLOOR_END,
  version: "floor",
  renderAssignment: renderBashBunFloor,
} as const;
const powerShellBunFloor = {
  start: BUN_FLOOR_START,
  end: BUN_FLOOR_END,
  version: "floor",
  renderAssignment: renderPowerShellBunFloor,
} as const;

const GENERATED_SCRIPTS: ReadonlyArray<GeneratedScript> = [
  { path: "docks-kit", blocks: [bashBunPin, bashBunFloor] },
  { path: "install.sh", blocks: [bashBunPin] },
  { path: "docks-kit.ps1", blocks: [powerShellBunPin, powerShellBunFloor] },
  { path: "install.ps1", blocks: [powerShellBunPin] },
];

function bunVersions(root: string): BunVersions {
  const manifest = JSON.parse(readFileSync(join(root, "SoT", "toolchain.json"), "utf8")) as {
    tools?: { bun?: { verified?: unknown; floor?: unknown } };
  };
  const verified = manifest.tools?.bun?.verified;
  if (typeof verified !== "string" || verified === "") {
    throw new Error("SoT/toolchain.json has no verified Bun version");
  }
  const floor = manifest.tools?.bun?.floor;
  if (typeof floor !== "string" || floor === "") {
    throw new Error("SoT/toolchain.json has no Bun version floor");
  }
  return { verified, floor };
}

function pinnedScript(root: string, script: GeneratedScript, versions: BunVersions): string {
  let pinned = readFileSync(join(root, script.path), "utf8");
  for (const block of script.blocks) {
    const start = pinned.indexOf(block.start);
    const end = pinned.indexOf(block.end);
    if (start === -1 || end === -1 || end < start) {
      throw new Error(`${script.path} is missing the ${block.start}/${block.end} markers`);
    }
    if (pinned.indexOf(block.start, start + block.start.length) !== -1) {
      throw new Error(
        `${script.path} holds more than one ${block.start} marker; keep one ${block.start}/${block.end} block`,
      );
    }
    const replacement = `${block.start}\n${block.renderAssignment(versions[block.version])}\n${block.end}`;
    pinned = pinned.slice(0, start) + replacement + pinned.slice(end + block.end.length);
  }
  return pinned;
}

function pinnedScripts(
  root: string,
): ReadonlyArray<{ readonly path: string; readonly content: string }> {
  const versions = bunVersions(root);
  return GENERATED_SCRIPTS.map((script) => ({
    path: script.path,
    content: pinnedScript(root, script, versions),
  }));
}

interface CliOptions {
  readonly check: boolean;
  readonly root: string;
  readonly customRoot: boolean;
}

function parseCli(argv: ReadonlyArray<string>): CliOptions {
  let check = false;
  let customRoot = false;
  let root = resolve(import.meta.dirname, "..", "..");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") check = true;
    else if (arg === "--source-root") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--source-root requires a path");
      root = resolve(value);
      customRoot = true;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, root, customRoot };
}

function main(argv: ReadonlyArray<string>): number {
  const options = parseCli(argv);
  const scripts = pinnedScripts(options.root);
  if (!options.check) {
    for (const script of scripts) writeFileSync(join(options.root, script.path), script.content);
    return 0;
  }
  const repair = options.customRoot
    ? "run bun cli/scripts/bun-pins.ts with the same --source-root and without --check"
    : "run bun run regen";
  const stale = scripts.filter(
    (script) => readFileSync(join(options.root, script.path), "utf8") !== script.content,
  );
  for (const script of stale) {
    console.error(`the Bun pin of ${script.path} differs from SoT/toolchain.json; ${repair}`);
  }
  return stale.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
