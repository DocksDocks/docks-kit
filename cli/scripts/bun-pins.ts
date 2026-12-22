import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type HostTarget, parseHostTargets } from "../src/engine-native/os/targetData";

const TOOLCHAIN_SOURCE = "SoT/toolchain.json";
const HOSTS_SOURCE = "cli/src/engine-native/os/targets.json";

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

const PLATFORM_NAMES: Readonly<Record<HostTarget["platform"], string>> = {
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
    const archs = hosts.filter((host) => host.platform === platform).map(({ arch }) => arch);
    return `${PLATFORM_NAMES[platform]} on ${archs.join(" and ")}`;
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
  { path: "install.sh", blocks: [bashBunPin, bashBunFloor, hostBlock(installerHosts)] },
  {
    path: "docks-kit.ps1",
    blocks: [powerShellBunPin, powerShellBunFloor, hostBlock(powerShellLauncherHosts)],
  },
  {
    path: "install.ps1",
    blocks: [powerShellBunPin, powerShellBunFloor, hostBlock(powerShellInstallerHosts)],
  },
];

function bunVersions(root: string): BunVersions {
  const manifest: unknown = JSON.parse(readFileSync(join(root, "SoT", "toolchain.json"), "utf8"));
  const tools: unknown = Object.getOwnPropertyDescriptor(manifest, "tools")?.value;
  const bun = typeof tools === "object" && tools !== null && "bun" in tools ? tools.bun : undefined;
  if (
    typeof bun !== "object" ||
    bun === null ||
    !("verified" in bun) ||
    typeof bun.verified !== "string" ||
    bun.verified === ""
  ) {
    throw new Error("SoT/toolchain.json has no verified Bun version");
  }
  const floor = "floor" in bun ? bun.floor : undefined;
  if (typeof floor !== "string" || floor === "") {
    throw new Error("SoT/toolchain.json has no Bun version floor");
  }
  return { verified: bun.verified, floor };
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

function hostTargets(root: string): ReadonlyArray<HostTarget> {
  const path = join(root, HOSTS_SOURCE);
  if (!existsSync(path)) throw new Error(`${path} is missing; it holds the host matrix`);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let hosts: ReadonlyArray<HostTarget>;
  try {
    hosts = parseHostTargets(data);
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!hosts.some((host) => host.unameKeys.length > 0)) {
    throw new Error(
      `${path}: the host matrix has no target with uname keys; docks-kit and install.sh need one`,
    );
  }
  if (!hosts.some((host) => host.processorArchitectures.length > 0)) {
    throw new Error(
      `${path}: the host matrix has no Windows target; docks-kit.ps1 and install.ps1 need one`,
    );
  }
  return hosts;
}

function renderedScripts(root: string): ReadonlyArray<RenderedScript> {
  const sources = { bun: bunVersions(root), hosts: hostTargets(root) };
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

function main(argv: ReadonlyArray<string>): number {
  const options = parseCli(argv);
  const scripts = renderedScripts(options.root);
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
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
