import { version } from "../../package.json" with { type: "json" };

export function validVersion(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new Error("package.json has no valid version");
  }
  return value;
}

export const KIT_VERSION: string = validVersion(version);
