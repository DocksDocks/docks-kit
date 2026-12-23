import { platformName, type PlatformName } from "./index";
import { parseHostTargets, type HostTarget } from "./targetData";
import targets from "./targets.json" with { type: "json" };

const HOST_TARGETS = parseHostTargets(targets);

function targetFor(platform: PlatformName, arch: string): HostTarget | undefined {
  return HOST_TARGETS.find((t) => t.platform === platform && t.arch === arch);
}

export function targetForHost(platform: NodeJS.Platform, arch: string): HostTarget | undefined {
  return targetFor(platformName(platform), arch);
}
