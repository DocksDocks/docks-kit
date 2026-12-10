import { platformName, type PlatformName } from "./index";

type TargetId = "linux-x64" | "linux-arm64" | "darwin-arm64" | "windows-x64";

type TargetArch = "x64" | "arm64";

export interface HostTarget {
  readonly id: TargetId;
  readonly platform: PlatformName;
  readonly arch: TargetArch;

  readonly unameKeys: ReadonlyArray<string>;

  readonly processorArchitectures: ReadonlyArray<string>;
}

const target = (
  id: TargetId,
  platform: PlatformName,
  arch: TargetArch,
  unameKeys: ReadonlyArray<string>,
  processorArchitectures: ReadonlyArray<string>,
): HostTarget => ({
  id,
  platform,
  arch,
  unameKeys,
  processorArchitectures,
});

export const HOST_TARGETS: ReadonlyArray<HostTarget> = [
  target("linux-x64", "linux", "x64", ["Linux-x86_64"], []),
  target("linux-arm64", "linux", "arm64", ["Linux-aarch64"], []),
  target("darwin-arm64", "darwin", "arm64", ["Darwin-arm64"], []),
  target("windows-x64", "windows", "x64", [], ["AMD64"]),
];

function targetFor(platform: PlatformName, arch: string): HostTarget | undefined {
  return HOST_TARGETS.find((t) => t.platform === platform && t.arch === arch);
}

export function targetForHost(platform: NodeJS.Platform, arch: string): HostTarget | undefined {
  return targetFor(platformName(platform), arch);
}
