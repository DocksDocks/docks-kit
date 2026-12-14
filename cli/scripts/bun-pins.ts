import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { HOST_TARGETS, HostTarget } from "../src/engine-native/os/targets";

const TOOLCHAIN_SOURCE = "SoT/toolchain.json";
const HOSTS_MODULE = "cli/src/engine-native/os/targets.ts";
const HOSTS_SOURCE = `HOST_TARGETS in ${HOSTS_MODULE}`;

interface BunVersions {
  readonly verified: string;
  readonly floor: string;
}

interface Sources {
  readonly bun: BunVersions;
  readonly hosts: ReadonlyArray<HostTarget>;
}

interface GeneratedBlock {
  readonly name: string;
  readonly start: string;
  readonly end: string;
  readonly source: string;
  readonly render: (sources: Sources) => string;
}

interface GeneratedScript {
  readonly path: string;
  readonly blocks: ReadonlyArray<GeneratedBlock>;
}

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  linux: "Linux",
  darwin: "macOS",
  windows: "Windows",
};

function listed(items: ReadonlyArray<string>): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function matrixClause(hosts: ReadonlyArray<HostTarget>): string {
  const platforms = [...new Set(hosts.map(({ platform }) => platform))];
  const supported = platforms.map((platform) => {
    const name = PLATFORM_NAMES[platform];
    if (name === undefined) throw new Error(`HOST_TARGETS names the unknown platform ${platform}`);
    const archs = hosts.filter((host) => host.platform === platform).map(({ arch }) => arch);
    return `${name} on ${archs.join(" and ")}`;
  });
  return `docks-kit supports ${listed(supported)}`;
}

const bashHostCase = (keys: ReadonlyArray<string>, separator: string, refusal: string): string =>
  [
    'case "$HOST" in',
    `  ${keys.join(separator)}) ;;`,
    "  *)",
    `    ${refusal}`,
    "    exit 1",
    "    ;;",
    "esac",
  ].join("\n");

const launcherHosts = ({ hosts }: Sources): string =>
  bashHostCase(
    hosts.flatMap((host) => host.unameKeys),
    " | ",
    `echo "[docks-kit] unsupported host $HOST; ${matrixClause(hosts)} - on Windows run docks-kit.ps1 instead." >&2`,
  );

const installerHosts = ({ hosts }: Sources): string =>
  bashHostCase(
    hosts.flatMap((host) => host.unameKeys),
    "|",
    `err "unsupported host $HOST; ${matrixClause(hosts)}."`,
  );

const powerShellLauncherHosts = ({ hosts }: Sources): string =>
  [
    "switch ($ProcessorArchitecture) {",
    ...hosts
      .flatMap((host) => host.processorArchitectures)
      .map((architecture) => `  '${architecture}' { }`),
    "  default {",
    '    $HostName = "Windows-$ProcessorArchitecture"',
    `    [Console]::Error.WriteLine("[docks-kit] unsupported host $HostName; ${matrixClause(hosts)}.")`,
    "    exit 1",
    "  }",
    "}",
  ].join("\n");

const powerShellInstallerHosts = ({ hosts }: Sources): string =>
  [
    `if (${hosts
      .flatMap((host) => host.processorArchitectures)
      .map((architecture) => `$ProcessorArchitecture -ne '${architecture}'`)
      .join(" -and ")}) {`,
    `  Write-ErrorMessage "unsupported host Windows-$ProcessorArchitecture; ${matrixClause(hosts)}."`,
    "  exit 1",
    "}",
  ].join("\n");

const bunBlock = (
  name: string,
  marker: string,
  render: (versions: BunVersions) => string,
): GeneratedBlock => ({
  name,
  start: `# BEGIN GENERATED ${marker}`,
  end: `# END GENERATED ${marker}`,
  source: TOOLCHAIN_SOURCE,
  render: ({ bun }) => render(bun),
});

const hostBlock = (render: (sources: Sources) => string): GeneratedBlock => ({
  name: "host matrix",
  start: "# BEGIN GENERATED HOSTS",
  end: "# END GENERATED HOSTS",
  source: HOSTS_SOURCE,
  render,
});

const bashBunPin = bunBlock(
  "Bun pin",
  "BUN PIN",
  ({ verified }) => `BUN_PIN=${JSON.stringify(verified)}`,
);
const powerShellBunPin = bunBlock(
  "Bun pin",
  "BUN PIN",
  ({ verified }) => `$BunPin = ${JSON.stringify(verified)}`,
);
const bashBunFloor = bunBlock(
  "Bun floor",
  "BUN FLOOR",
  ({ floor }) => `BUN_FLOOR=${JSON.stringify(floor)}`,
);
const powerShellBunFloor = bunBlock(
  "Bun floor",
  "BUN FLOOR",
  ({ floor }) => `$BunFloor = ${JSON.stringify(floor)}`,
);

const GENERATED_SCRIPTS: ReadonlyArray<GeneratedScript> = [
  { path: "docks-kit", blocks: [bashBunPin, bashBunFloor, hostBlock(launcherHosts)] },
  { path: "install.sh", blocks: [bashBunPin, hostBlock(installerHosts)] },
  {
    path: "docks-kit.ps1",
    blocks: [powerShellBunPin, powerShellBunFloor, hostBlock(powerShellLauncherHosts)],
  },
  { path: "install.ps1", blocks: [powerShellBunPin, hostBlock(powerShellInstallerHosts)] },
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

interface RenderedScript {
  readonly path: string;
  readonly content: string;
  readonly staleBlocks: ReadonlyArray<GeneratedBlock>;
}

function renderedScript(root: string, script: GeneratedScript, sources: Sources): RenderedScript {
  let content = readFileSync(join(root, script.path), "utf8");
  const staleBlocks: Array<GeneratedBlock> = [];
  for (const block of script.blocks) {
    const start = content.indexOf(block.start);
    const end = content.indexOf(block.end);
    if (start === -1 || end === -1 || end < start) {
      throw new Error(`${script.path} is missing the ${block.start}/${block.end} markers`);
    }
    if (content.indexOf(block.start, start + block.start.length) !== -1) {
      throw new Error(
        `${script.path} holds more than one ${block.start} marker; keep one ${block.start}/${block.end} block`,
      );
    }
    const replacement = `${block.start}\n${block.render(sources)}\n${block.end}`;
    if (content.slice(start, end + block.end.length) !== replacement) staleBlocks.push(block);
    content = content.slice(0, start) + replacement + content.slice(end + block.end.length);
  }
  return { path: script.path, content, staleBlocks };
}

async function hostTargets(root: string): Promise<ReadonlyArray<HostTarget>> {
  const path = join(root, HOSTS_MODULE);
  if (!existsSync(path)) throw new Error(`${path} is missing; it holds HOST_TARGETS`);
  const module = (await import(pathToFileURL(path).href)) as {
    HOST_TARGETS?: typeof HOST_TARGETS;
  };
  if (!Array.isArray(module.HOST_TARGETS)) throw new Error(`${path} exports no HOST_TARGETS array`);
  return module.HOST_TARGETS;
}

async function renderedScripts(root: string): Promise<ReadonlyArray<RenderedScript>> {
  const sources = { bun: bunVersions(root), hosts: await hostTargets(root) };
  return GENERATED_SCRIPTS.map((script) => renderedScript(root, script, sources));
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

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const options = parseCli(argv);
  const scripts = await renderedScripts(options.root);
  if (!options.check) {
    for (const script of scripts) writeFileSync(join(options.root, script.path), script.content);
    return 0;
  }
  const repair = options.customRoot
    ? "run bun cli/scripts/bun-pins.ts with the same --source-root and without --check"
    : "run bun run regen";
  const stale = scripts.flatMap(({ path, staleBlocks }) =>
    staleBlocks.map(
      (block) => `the ${block.name} of ${path} differs from ${block.source}; ${repair}`,
    ),
  );
  for (const line of stale) console.error(line);
  return stale.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
