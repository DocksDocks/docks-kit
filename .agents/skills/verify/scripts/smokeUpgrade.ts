import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export function homeSnapshot(root: string): Array<string> {
  const rows: Array<string> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path, { bigint: true });
      const kind = stat.isSymbolicLink()
        ? "link"
        : stat.isDirectory()
          ? "dir"
          : stat.isFile()
            ? "file"
            : "other";
      const content = stat.isFile()
        ? createHash("sha256").update(readFileSync(path)).digest("hex")
        : stat.isSymbolicLink()
          ? JSON.stringify(readlinkSync(path))
          : "";
      const identity = [stat.mode, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
      rows.push(`${path.slice(root.length)} ${kind} ${identity.join(" ")} ${content}`);
      if (kind === "dir") walk(path);
    }
  };
  walk(root);
  return rows;
}

export const SYNC_FOOTER = "--- Sync complete ---";

export function previewProblems(lines: ReadonlyArray<string>): Array<string> {
  const footer = lines.indexOf(SYNC_FOOTER);
  if (footer < 0) return [`no "${SYNC_FOOTER}" line`];
  const listed = lines.slice(0, footer).filter((line) => line !== "");
  const planned = listed.filter(
    (line) => line.startsWith("[dry-run]") && line.trim() !== "[dry-run]",
  );
  return [
    ...(planned.length === 0 ? [`no [dry-run] line before "${SYNC_FOOTER}"`] : []),
    ...listed
      .filter((line) => !line.startsWith("[dry-run]"))
      .map((line) => `a preview line without [dry-run]: ${line.slice(0, 160)}`),
  ];
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function entries(value: unknown): Array<[string, unknown]> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value)
    : [];
}

function thinkingOverrides(
  models: unknown,
): Array<[provider: string, id: string, thinking: unknown]> {
  return entries(field(models, "providers")).flatMap(([provider, settings]) =>
    entries(field(settings, "modelOverrides")).flatMap(
      ([id, override]): Array<[string, string, unknown]> => {
        const thinking = field(override, "thinking");
        return thinking === undefined ? [] : [[provider, id, thinking]];
      },
    ),
  );
}

function thinkingOf(models: unknown, provider: string, id: string): unknown {
  return field(
    field(field(field(field(models, "providers"), provider), "modelOverrides"), id),
    "thinking",
  );
}

export function keptOverrides(
  seedModels: unknown,
  sotModels: unknown,
  deployedModels: unknown,
): Array<string> {
  return thinkingOverrides(seedModels)
    .filter(
      ([provider, id, thinking]) =>
        thinkingOf(sotModels, provider, id) === undefined &&
        !isDeepStrictEqual(thinkingOf(deployedModels, provider, id), thinking),
    )
    .map(
      ([provider, id]) =>
        `sync dropped or changed the deployed thinking override of ${provider}/${id}`,
    );
}

export function missingOverrides(sotModels: unknown, deployedModels: unknown): Array<string> {
  const problems: Array<string> = [];
  for (const [provider, id, wanted] of thinkingOverrides(sotModels)) {
    const deployed = thinkingOf(deployedModels, provider, id);
    if (deployed === undefined) {
      problems.push(`the deployed models.yml has no thinking override of ${provider}/${id}`);
    } else if (!isDeepStrictEqual(deployed, wanted)) {
      problems.push(`the deployed thinking override of ${provider}/${id} differs from the SoT`);
    }
  }
  return problems;
}
