const PLATFORMS = ["linux", "darwin", "windows"] as const;
const ARCHITECTURES = ["x64", "arm64"] as const;
const FIELDS = ["id", "platform", "arch", "unameKeys", "processorArchitectures"];
const UNAME_KEY = /^[A-Za-z0-9_]+-[A-Za-z0-9_]+$/;
const PROCESSOR_ARCHITECTURE = /^[A-Za-z0-9_]+$/;

type TargetPlatform = (typeof PLATFORMS)[number];
type TargetArch = (typeof ARCHITECTURES)[number];

export interface HostTarget {
  readonly id: `${TargetPlatform}-${TargetArch}`;
  readonly platform: TargetPlatform;
  readonly arch: TargetArch;
  readonly unameKeys: ReadonlyArray<string>;
  readonly processorArchitectures: ReadonlyArray<string>;
}

function hostNames(
  entry: Readonly<Record<string, unknown>>,
  field: "unameKeys" | "processorArchitectures",
  pattern: RegExp,
  at: string,
): ReadonlyArray<string> {
  const value = entry[field];
  if (!Array.isArray(value)) throw new Error(`${at} has a ${field} that is not an array`);
  return value.map((name: unknown) => {
    if (typeof name !== "string" || !pattern.test(name)) {
      throw new Error(
        `${at} has the ${field} value ${JSON.stringify(name)}, which does not match ${pattern.source}`,
      );
    }
    return name;
  });
}

function hostTarget(value: unknown, index: number): HostTarget {
  const at = `entry ${String(index)}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${at} is not an object`);
  }
  const entry: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(value));
  const fields = Object.keys(entry);
  const missing = FIELDS.find((field) => !fields.includes(field));
  if (missing !== undefined) throw new Error(`${at} has no ${missing} field`);
  const unknown = fields.find((field) => !FIELDS.includes(field));
  if (unknown !== undefined)
    throw new Error(`${at} has the unknown field ${JSON.stringify(unknown)}`);
  const platform = PLATFORMS.find((name) => name === entry["platform"]);
  if (platform === undefined) {
    throw new Error(
      `${at} has the platform ${JSON.stringify(entry["platform"])}, not one of ${PLATFORMS.join(", ")}`,
    );
  }
  const arch = ARCHITECTURES.find((name) => name === entry["arch"]);
  if (arch === undefined) {
    throw new Error(
      `${at} has the arch ${JSON.stringify(entry["arch"])}, not one of ${ARCHITECTURES.join(", ")}`,
    );
  }
  const id = `${platform}-${arch}` as const;
  if (entry["id"] !== id)
    throw new Error(`${at} has the id ${JSON.stringify(entry["id"])}, not "${id}"`);
  const unameKeys = hostNames(entry, "unameKeys", UNAME_KEY, at);
  const processorArchitectures = hostNames(
    entry,
    "processorArchitectures",
    PROCESSOR_ARCHITECTURE,
    at,
  );
  const [needed, unused] =
    platform === "windows"
      ? [processorArchitectures, unameKeys]
      : [unameKeys, processorArchitectures];
  if (needed.length === 0 || unused.length > 0) {
    throw new Error(
      platform === "windows"
        ? `${at} on windows needs processorArchitectures and no unameKeys`
        : `${at} on ${platform} needs unameKeys and no processorArchitectures`,
    );
  }
  return { id, platform, arch, unameKeys, processorArchitectures };
}

export function parseHostTargets(value: unknown): ReadonlyArray<HostTarget> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("the host matrix is not a non-empty array");
  }
  const targets = value.map((entry: unknown, index) => hostTarget(entry, index));
  const repeated = targets.find(
    (target, index) => targets.findIndex(({ id }) => id === target.id) !== index,
  );
  if (repeated !== undefined) throw new Error(`the host matrix repeats the target ${repeated.id}`);
  return targets;
}
